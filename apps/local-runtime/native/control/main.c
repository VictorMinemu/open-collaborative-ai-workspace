// SPDX-License-Identifier: AGPL-3.0-only
// The parent keeps the installation lease for the lifetime of the writer. This
// helper owns the kernel listener. Only length-bounded, numbered lines cross its
// inherited pipes. No command, token or home path appears in the command line.
#ifdef __linux__
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef OCW_CONTROL_BUILD
#error Missing control source and target identity
#endif

#define CLIENTS 24
#define REQUEST (1024u * 1024u)
#define RESPONSE (4u * REQUEST)
#define FIRST_MS 5000u
// Browser sign-in has a 16 minute budget and 30 seconds of transport slack.
// Keep the idle and write deadlines much shorter than the action ceiling.
#define ACTION_MS 1020000u
#define WRITE_MS 10000u
#define TAG_SIZE 24
#define POLL_MS 10

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <aclapi.h>
#include <tlhelp32.h>
#include <fcntl.h>
#include <io.h>

typedef HANDLE channel;
#define INVALID_CHANNEL INVALID_HANDLE_VALUE
static uint64_t now_ms(void) { return GetTickCount64(); }
static int input(void *p, size_t size) {
    DWORD avail = 0;
    if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), NULL, 0, NULL, &avail, NULL)) return -1;
    if (!avail) return 0;
    int n = _read(0, p, (unsigned)(size < avail ? size : avail));
    return n > 0 ? n : -1;
}
#else
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

typedef int channel;
#define INVALID_CHANNEL (-1)
static uint64_t now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) exit(1);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000;
}
static int nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}
static int take(channel s, void *p, size_t size) {
    ssize_t n = read(s, p, size);
    if (n < 0 && (errno == EWOULDBLOCK || errno == EINTR)) return 0;
    return n > 0 ? (int)n : -1;
}
static int input(void *p, size_t size) { return take(STDIN_FILENO, p, size); }
static int send_bytes(channel s, const void *p, size_t size) {
    ssize_t n = write(s, p, size);
    if (n < 0 && (errno == EWOULDBLOCK || errno == EINTR)) return 0;
    return n > 0 ? (int)n : -1;
}
#endif

struct client {
    channel fd;
    unsigned long long id;
    uint64_t deadline;
    char *buf;
    size_t used, sent;
    int pending;
};
static struct client clients[CLIENTS];
static unsigned long long next_id;

#ifdef _WIN32
// One protected allow ACE for the caller's actual logon SID. The user SID
// must own the object too. Verify both at creation and on the connected handle.
static PSID user_sid, logon_sid;
static SECURITY_DESCRIPTOR descriptor;
static SECURITY_ATTRIBUTES security;
static HANDLE installation, parent, retained;
static char pipe_name[128];

static void *token_info(HANDLE token, TOKEN_INFORMATION_CLASS type) {
    DWORD bytes = 0;
    GetTokenInformation(token, type, NULL, 0, &bytes);
    if (!bytes || bytes > 1048576) return NULL;
    void *data = malloc(bytes);
    if (!data || !GetTokenInformation(token, type, data, bytes, &bytes)) {
        free(data);
        return NULL;
    }
    return data;
}
static int policy(const char *name) {
    const char *prefix = "\\\\.\\pipe\\ocw-runtime-";
    if (strncmp(name, prefix, strlen(prefix)) != 0 ||
        strlen(name + strlen(prefix)) != 64 ||
        strspn(name + strlen(prefix), "0123456789abcdef") != 64) return 0;
    strcpy(pipe_name, name);
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 0;
    TOKEN_USER *user = token_info(token, TokenUser);
    TOKEN_GROUPS *groups = token_info(token, TokenGroups);
    CloseHandle(token);
    if (!user || !groups) return 0;
    user_sid = user->User.Sid;
    for (DWORD i = 0; i < groups->GroupCount; ++i)
        if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID) {
            if (logon_sid) return 0;
            logon_sid = groups->Groups[i].Sid;
        }
    if (!logon_sid || !IsValidSid(logon_sid) || !IsValidSid(user_sid)) return 0;
    DWORD size = sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(logon_sid);
    ACL *acl = malloc(size);
    if (!acl || !InitializeAcl(acl, size, ACL_REVISION) ||
        !AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, logon_sid) ||
        !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorOwner(&descriptor, user_sid, FALSE) ||
        !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE) ||
        !SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) return 0;
    security.nLength = sizeof(security);
    security.lpSecurityDescriptor = &descriptor;
    security.bInheritHandle = FALSE;
    return 1;
}
static int trusted(HANDLE h) {
    PSID owner = NULL;
    PACL acl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    DWORD revision;
    SECURITY_DESCRIPTOR_CONTROL flags;
    ACCESS_ALLOWED_ACE *ace;
    if (GetSecurityInfo(h, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                        &owner, NULL, &acl, NULL, &sd) != ERROR_SUCCESS) return 0;
    int ok = owner && EqualSid(owner, user_sid) && acl && IsValidAcl(acl) && acl->AceCount == 1 &&
             GetSecurityDescriptorControl(sd, &flags, &revision) && (flags & SE_DACL_PROTECTED) &&
             GetAce(acl, 0, (void **)&ace) && ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
             ace->Header.AceFlags == 0 && ace->Mask == FILE_ALL_ACCESS &&
             EqualSid(&ace->SidStart, logon_sid);
    LocalFree(sd);
    return ok;
}
// Keep the first-instance handle alive in the launching writer too. If this
// process dies, ownership cannot be reacquired before the writer exits. Find
// the parent from the kernel, never from a caller-supplied process ID.
static int retain_in_writer(void) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32 entry = { 0 };
    entry.dwSize = sizeof(entry);
    DWORD pid = 0;
    for (BOOL ok = Process32First(snapshot, &entry); ok; ok = Process32Next(snapshot, &entry)) {
        if (entry.th32ProcessID == GetCurrentProcessId()) {
            pid = entry.th32ParentProcessID;
            break;
        }
    }
    CloseHandle(snapshot);
    if (!pid) return 0;
    parent = OpenProcess(PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, pid);
    return parent && WaitForSingleObject(parent, 0) == WAIT_TIMEOUT &&
           DuplicateHandle(GetCurrentProcess(), installation, parent, &retained, 0, FALSE, 0);
}
static int acquire(void) {
    // The first instance is itself the exclusive kernel lease. Keep its
    // handle open even as clients disconnect. No remote pipe instances.
    for (int i = 0; i < CLIENTS; ++i) {
        HANDLE h = CreateNamedPipeA(pipe_name,
            PIPE_ACCESS_DUPLEX | (i ? 0 : FILE_FLAG_FIRST_PIPE_INSTANCE),
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            CLIENTS, 65536, 65536, 0, &security);
        if (h == INVALID_HANDLE_VALUE || !trusted(h)) return 0;
        clients[i].fd = h;
    }
    installation = clients[0].fd;
    return retain_in_writer();
}
static int current(void) { return trusted(installation); }
static int publish(void) { return current(); }
static void cleanup(void) {
    if (retained) {
        HANDLE local;
        if (DuplicateHandle(parent, retained, GetCurrentProcess(), &local, 0, FALSE, DUPLICATE_CLOSE_SOURCE))
            CloseHandle(local);
    }
    if (parent) CloseHandle(parent);
}
static void drop(channel fd) { DisconnectNamedPipe(fd); }
static int take(channel fd, void *p, size_t size) {
    DWORD n = 0;
    if (!PeekNamedPipe(fd, NULL, 0, NULL, &n, NULL)) return -1;
    if (!n) return 0;
    if (ReadFile(fd, p, (DWORD)size, &n, NULL)) return n ? (int)n : -1;
    return GetLastError() == ERROR_NO_DATA ? 0 : -1;
}
static int send_bytes(channel fd, const void *p, size_t size) {
    DWORD n = 0;
    if (size > 16384) size = 16384;
    return WriteFile(fd, p, (DWORD)size, &n, NULL) ? (int)n : -1;
}
static void wait_ready(void) { Sleep(POLL_MS); }
static channel connect_peer(struct client *c) {
    if (!ConnectNamedPipe(c->fd, NULL) && GetLastError() != ERROR_PIPE_CONNECTED) {
        if (GetLastError() == ERROR_NO_DATA) drop(c->fd);
        return INVALID_CHANNEL;
    }
    if (trusted(c->fd)) return c->fd;
    drop(c->fd);
    return INVALID_CHANNEL;
}
// The client verifies the descriptor on the actual handle used for the
// exchange. A check followed by a second CreateFile would allow substitution.
static int request(void) {
    HANDLE pipe = CreateFileA(pipe_name, GENERIC_READ | GENERIC_WRITE | READ_CONTROL, 0, NULL,
                              OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
    // Exit 2 is reserved for an actually absent daemon. A denied or occupied
    // pipe must never take the CLI's offline path.
    if (pipe == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND ? 2 : 1;
    if (!trusted(pipe)) return 1;
    DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
    if (!SetNamedPipeHandleState(pipe, &mode, NULL, NULL)) return 1;
    if (puts(OCW_CONTROL_BUILD) < 0 || fflush(stdout)) return 1;
    char buf[16384];
    uint64_t deadline = now_ms() + ACTION_MS;
    while (now_ms() < deadline) {
        int n = input(buf, sizeof(buf));
        if (n < 0) return 0;
        for (int i = 0; i < n && now_ms() < deadline;) {
            int count = send_bytes(pipe, buf + i, n - i);
            if (count < 0) return 1;
            if (!count) Sleep(1);
            i += count;
        }
        n = take(pipe, buf, sizeof(buf));
        if (n < 0) return 1;
        if (n && (fwrite(buf, 1, n, stdout) != (size_t)n || fflush(stdout))) return 1;
        if (!n) Sleep(1);
    }
    return 1;
}
#else
// The parent passes an open descriptor of the private installation directory.
// flock follows this open file description across exec. Both sides retain it
// until final teardown. No replaceable lock file or PID check is involved.
#define ROOT_FD 3
static struct sockaddr_un addr;
static struct stat root, bound;
static char witness[96];
static int listener = -1, published;
static int same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}
static int private_mode(const struct stat *st, mode_t expected) {
    return st->st_uid == geteuid() && (st->st_mode & 07777) == expected;
}
static int private_directory(void) {
    struct stat st;
    return !fstat(ROOT_FD, &st) && S_ISDIR(st.st_mode) && same(&st, &root) && private_mode(&st, 0700);
}
static int policy(const char *name) {
    size_t size = strlen(name);
    if (!size || size >= sizeof(addr.sun_path) || name[0] == '.' ||
        strspn(name, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.") != size) return 0;
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, name, size + 1);
    return 1;
}
static int identify(const struct stat *st) {
    int n = snprintf(witness, sizeof(witness), ".ocw-control-v1-%llx-%llx",
        (unsigned long long)st->st_dev, (unsigned long long)st->st_ino);
    return n > 0 && (size_t)n < sizeof(witness);
}
static int owned(const char *name, const struct stat *gen, nlink_t links) {
    struct stat st;
    return !lstat(name, &st) && S_ISSOCK(st.st_mode) && private_mode(&st, 0600) &&
           st.st_nlink == links && same(gen, &st);
}
// A generation has two links to the same socket inode. An unrelated file,
// socket or symlink, or an unverified partial bind, is never reclaimed.
static int matches(const struct stat *gen) {
    return owned(witness, gen, 2) && owned(addr.sun_path, gen, 2);
}
static int remove_owned(const struct stat *gen) {
    return matches(gen) && !unlink(addr.sun_path) && owned(witness, gen, 1) && !unlink(witness);
}
static int acquire(void) {
    if (fstat(ROOT_FD, &root) || !private_directory() ||
        flock(ROOT_FD, LOCK_EX | LOCK_NB) || fchdir(ROOT_FD) || !private_directory()) return 0;
    struct stat old;
    if (lstat(addr.sun_path, &old)) return errno == ENOENT;
    if (!S_ISSOCK(old.st_mode) || !identify(&old) || !matches(&old)) return 0;
    int probe = socket(AF_UNIX, SOCK_STREAM, 0);
    if (probe < 0) return 0;
    int stale = nonblock(probe) && connect(probe, (struct sockaddr *)&addr, sizeof(addr)) == -1 &&
                errno == ECONNREFUSED;
    close(probe);
    return stale && private_directory() && remove_owned(&old);
}
static int current(void) {
    return published && private_directory() && matches(&bound);
}
static int publish(void) {
    // No chmod of a mutable pathname. The socket is private from birth.
    umask(0177);
    listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listener < 0 || !nonblock(listener) || !private_directory() ||
        bind(listener, (struct sockaddr *)&addr, sizeof(addr)) ||
        lstat(addr.sun_path, &bound) || !owned(addr.sun_path, &bound, 1)) return 0;
    if (!identify(&bound) || link(addr.sun_path, witness)) {
        if (owned(addr.sun_path, &bound, 1)) unlink(addr.sun_path);
        return 0;
    }
    published = 1;
    return current() && !listen(listener, CLIENTS);
}
static void cleanup(void) {
    if (listener != -1) close(listener);
    if (current()) remove_owned(&bound);
}
static void drop(channel fd) { close(fd); }
static void wait_ready(void) {
    struct pollfd wait[CLIENTS + 2];
    int count = 0, capacity = 0;
    wait[count++] = (struct pollfd){ STDIN_FILENO, POLLIN, 0 };
    for (int i = 0; i < CLIENTS; ++i) {
        struct client *c = &clients[i];
        if (!c->id) { capacity = 1; continue; }
        wait[count++] = (struct pollfd){ c->fd, c->sent < c->used && c->pending ? POLLIN | POLLOUT : POLLIN, 0 };
    }
    if (capacity && listener >= 0) wait[count++] = (struct pollfd){ listener, POLLIN, 0 };
    (void)poll(wait, count, 250);
}
static channel connect_peer(struct client *c) {
    (void)c;
    int fd = accept(listener, NULL, NULL);
    if (fd < 0) return INVALID_CHANNEL;
#if defined(__APPLE__)
    uid_t uid;
    gid_t gid;
    int ok = !getpeereid(fd, &uid, &gid) && uid == geteuid();
#elif defined(__linux__)
    struct ucred cred;
    socklen_t len = sizeof(cred);
    int ok = !getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) &&
             len == sizeof(cred) && cred.uid == geteuid();
#else
#error Unsupported local control platform
#endif
    if (ok && nonblock(fd) && current()) return fd;
    drop(fd);
    return INVALID_CHANNEL;
}
#endif

static int announce(const char *message) {
    return puts(message) >= 0 && !fflush(stdout);
}
static int forward(struct client *c, const char *buf, size_t bytes) {
    if (printf("%llu ", c->id) < 0) return 0;
    return fwrite(buf, 1, bytes, stdout) == bytes && putchar('\n') != EOF && !fflush(stdout);
}
static int disconnect(struct client *c) {
    int ok = forward(c, "", 0);
    drop(c->fd);
    free(c->buf);
    c->buf = NULL;
    c->id = 0;
    c->pending = 0;
    c->sent = c->used = 0;
    return ok;
}
static int receive(struct client *c) {
    char block[16384];
    int n = take(c->fd, block, sizeof(block));
    if (n < 0 || (n && c->pending) || now_ms() >= c->deadline) return disconnect(c);
    if (n) {
        // One outstanding request per connection. Refuse extra pipelined
        // commands, NULs and raw newlines inside the request.
        char *end = memchr(block, '\n', n);
        if (memchr(block, '\0', n) || (end && end != &block[n-1])) return disconnect(c);
        size_t more = n - (end ? 1 : 0);
        if (c->used + more > REQUEST) return disconnect(c);
        if (!c->buf && !(c->buf = malloc(REQUEST))) return disconnect(c);
        memcpy(c->buf + c->used, block, more);
        c->used += more;
        if (end) {
            if (!c->used || !current()) return disconnect(c);
            if (!forward(c, c->buf, c->used)) return 0;
            free(c->buf);
            c->buf = NULL;
            c->pending = 1;
            c->used = 0;
            c->deadline = now_ms() + ACTION_MS;
        }
    }
    if (c->pending && c->buf) {
        int sent = send_bytes(c->fd, c->buf + c->sent, c->used - c->sent);
        if (sent < 0) return disconnect(c);
        c->sent += sent;
        if (c->sent == c->used) {
            free(c->buf);
            c->buf = NULL;
            c->pending = 0;
            c->sent = c->used = 0;
            c->deadline = now_ms() + FIRST_MS;
        }
    }
    return 1;
}
static int reply(char *line, size_t bytes) {
    char *end;
    unsigned long long id = strtoull(line, &end, 10);
    if (!id || *end != ' ' || end - line > TAG_SIZE) return 0;
    ++end;
    size_t size = bytes - (size_t)(end - line);
    if (size > RESPONSE + 1 || !size) return 0;
    for (int i = 0; i < CLIENTS; ++i) {
        struct client *c = &clients[i];
        if (id != c->id) continue;
        if (!c->pending || c->buf || !(c->buf = malloc(size))) return disconnect(c);
        memcpy(c->buf, end, size);
        c->used = size;
        c->deadline = now_ms() + WRITE_MS;
        break;
    }
    return 1; // Late replies to disconnected clients have no recipient.
}
static int run(void) {
    static char line[RESPONSE + TAG_SIZE + 2];
    size_t used = 0;
    int ready = 0;
    if (!acquire() || !announce(OCW_CONTROL_BUILD)) return 1;
    for (;;) {
        wait_ready();
        char block[65536];
        int n = input(block, sizeof(block));
        if (n < 0) return 0;
        for (int k = 0; k < n; ++k) {
            if (used == sizeof(line)-1 || !block[k]) return 1;
            line[used++] = block[k];
            if (block[k] != '\n') continue;
            line[used] = 0;
            if (!strcmp(line, "Q\n")) return 0;
            if (!ready) {
                if (strcmp(line, "L\n") || !publish() || !announce("READY")) return 1;
                ready = 1;
            } else if (!reply(line, used)) return 1;
            used = 0;
        }
        if (!ready) continue;
        for (int i = 0; i < CLIENTS; ++i) {
            struct client *c = &clients[i];
            if (c->id) {
                if (!receive(c)) return 1;
                continue;
            }
            channel fd = connect_peer(c);
            if (fd != INVALID_CHANNEL) {
                c->fd = fd;
                c->id = ++next_id;
                c->deadline = now_ms() + FIRST_MS;
            }
        }
    }
}

int main(int argc, char **argv) {
    if (argc != 3 || !policy(argv[2])) return 1;
#ifdef _WIN32
    _setmode(0, _O_BINARY);
    _setmode(1, _O_BINARY);
    if (!strcmp(argv[1], "client")) return request();
#else
    signal(SIGPIPE, SIG_IGN);
    if (!nonblock(STDIN_FILENO)) return 1;
#endif
    if (strcmp(argv[1], "owner")) return 1;
    int result = run();
#ifdef _WIN32
    // A failed helper retains the lease in the writer until that process exits.
    if (result && retained) return result;
#endif
    cleanup();
    return result;
}

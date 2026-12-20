/* ADR-0072. No pathname replacement fallback. Darwin and Linux have different
 * descriptor-relative exclusion primitives. An absent operation is a refusal. */
#ifndef OCW_FOLDER_OPS_H
#define OCW_FOLDER_OPS_H
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/xattr.h>
#include <unistd.h>
#ifdef __linux__
#include <linux/openat2.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#define MTIME(st) ((st).st_mtim)
#define CTIME(st) ((st).st_ctim)
static int below(int dir, const char *name, int flags, mode_t mode) {
  struct open_how how = {.flags=(uint64_t)(flags|O_NOFOLLOW|O_CLOEXEC),
    .mode=mode,.resolve=RESOLVE_NO_SYMLINKS|RESOLVE_BENEATH|RESOLVE_NO_XDEV};
  return (int)syscall(SYS_openat2, dir, name, &how, sizeof how);
}
static int exclusive(int from, const char *old, int to, const char *name) {
  return (int)syscall(SYS_renameat2,from,old,to,name,RENAME_NOREPLACE);
}
static int plain_metadata(int fd) {
  return flistxattr(fd, NULL, 0)==0;
}
static int local_volume(int fd) {
  struct statfs fs;
  if(fstatfs(fd,&fs)) return 0;
  /* ext, xfs, btrfs, tmpfs and local overlay. Still require the runtime probe. */
  return fs.f_type==0xef53 || fs.f_type==0x58465342 || fs.f_type==0x9123683e ||
         fs.f_type==0x01021994 || fs.f_type==0x794c7630;
}
#elif defined(__APPLE__)
#include <sys/acl.h>
#include <sys/mount.h>
#define MTIME(st) ((st).st_mtimespec)
#define CTIME(st) ((st).st_ctimespec)
static int below(int dir, const char *name, int flags, mode_t mode) {
  int fd=openat(dir,name,flags|O_NOFOLLOW|O_CLOEXEC,mode);
  if(fd<0)return fd;
  struct stat a,b;
  if(fstat(fd,&a)||fstat(dir,&b)||a.st_dev!=b.st_dev){close(fd);errno=EXDEV;return -1;}
  return fd;
}
static int exclusive(int from, const char *old, int to, const char *name) {
  return renameatx_np(from,old,to,name,RENAME_EXCL);
}
static int plain_metadata(int fd) {
  acl_t acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);
  if(acl!=NULL){
    acl_entry_t entry;
    int has=acl_get_entry(acl,ACL_FIRST_ENTRY,&entry)==0;
    acl_free(acl);
    if(has)return 0;
  }else if(errno!=ENOENT)return 0;
  /* APFS stamps even freshly created private files with provenance. Never
   * copy it. Reject all user payloads, resource forks and additional ACLs. */
  char names[sizeof("com.apple.provenance")];
  ssize_t n=flistxattr(fd,names,sizeof names,0);
  return n==0 || (n==(ssize_t)sizeof names && !memcmp(names,"com.apple.provenance",sizeof names));
}
static int local_volume(int fd) {
  struct statfs fs;
  return fstatfs(fd,&fs)==0 && (fs.f_flags&MNT_LOCAL) && strcmp(fs.f_fstypename,"apfs")==0;
}
#else
#error This target has no qualified folder primitive.
#endif
#endif

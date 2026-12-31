/* SPDX-License-Identifier: AGPL-3.0-only
 * One checkout lease, held by a child over private pipes. No paths enter argv
 * or lock records. Failure, EOF and malformed requests never authorize work. */
#define _GNU_SOURCE
#include <stdint.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef OCW_CHECKOUT_BUILD
#error "The build must bind the checkout source and target"
#endif
/* A test build never meets the leases of the person who runs it. */
#ifndef OCW_CHECKOUT_SPACE
#define OCW_CHECKOUT_SPACE "ocw-checkout-v1"
#endif
#define REQUIRE(c) do { if (!(c)) return 0; } while (0)
enum { DEPTH=128, PATH_CAP=32768, MAX_LEASES=512 };
typedef struct { uint64_t volume, file; } Identity;
typedef struct {
  uint32_t version, depth, root, git, managed;
  Identity space;
  Identity chain[DEPTH];
  char nonce[33];
} Claim;
static Claim mine;
static char cwd[PATH_CAP], expected_root[64], expected_leaf[64], name[48];
static int same(Identity a, Identity b) { return a.volume==b.volume && a.file==b.file; }
static int valid_nonce(const char *s) {
  return strlen(s)==32 && strspn(s,"0123456789abcdef")==32;
}
static int valid(const Claim *c) {
  return c->version==1 && c->depth>0 && c->depth<=DEPTH && c->root<c->depth &&
    c->git<=1 && c->managed<=1 && c->nonce[32]==0 && valid_nonce(c->nonce) &&
    c->chain[c->root].file && c->chain[c->depth-1].file;
}
static int expected(Identity id,const char *key) {
  char c[64];
  snprintf(c,sizeof c,"%" PRIu64 ":%" PRIu64,id.volume,id.file);
  return !strcmp(c,key);
}
static int overlaps(const Claim *a,const Claim *b) {
  if(same(a->chain[a->root],b->chain[b->root]) ||
     same(a->chain[a->depth-1],b->chain[b->depth-1]))return 1;
  if(a->git && b->git)return 0;
  for(uint32_t i=0;i<a->root;i++)if(same(a->chain[i],b->chain[b->root]))return 1;
  for(uint32_t i=0;i<b->root;i++)if(same(b->chain[i],a->chain[a->root]))return 1;
  return 0;
}
static int field(FILE *input,char *out,size_t n) {
  for(size_t i=0;i<n;i++) {
    int b=fgetc(input);
    REQUIRE(b!=EOF);
    out[i]=(char)b;
    if(!b)return i>0;
  }
  return 0;
}
static int read_request(FILE *input) {
  char kind[2];
  REQUIRE(field(input,cwd,sizeof cwd) && field(input,expected_root,sizeof expected_root) &&
          field(input,expected_leaf,sizeof expected_leaf) && field(input,kind,sizeof kind) &&
          field(input,mine.nonce,sizeof mine.nonce));
  REQUIRE((kind[0]=='G'||kind[0]=='N') && valid_nonce(mine.nonce));
  mine.git=(kind[0]=='G');
  mine.version=1;
  snprintf(name,sizeof name,"lease-%s",mine.nonce);
  return 1;
}
static int publish(int c) { return putchar(c)!=EOF && putchar('\n')!=EOF && !fflush(stdout); }
#ifndef _WIN32
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/mount.h>
#include <sys/acl.h>
#elif defined(__linux__)
#include <sys/vfs.h>
#else
#error "No checkout identity provider for this operating system"
#endif

#define DIR_FLAGS (O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
static int parent=-1, namespace_fd=-1, record_fd=-1, root_fd=-1, leaf_fd=-1;
static char directory[64];
static int same_stat(const struct stat *a,const struct stat *b) {
  return a->st_dev==b->st_dev && a->st_ino==b->st_ino;
}
static int supported(int fd) {
  struct statfs fs;
  REQUIRE(fstatfs(fd,&fs)==0);
#ifdef __APPLE__
  return (fs.f_flags&MNT_LOCAL)!=0 && !strcmp(fs.f_fstypename,"apfs");
#else
  /* Local ext, XFS, Btrfs, tmpfs and overlay. Never assume network lock semantics. */
  return fs.f_type==0xef53 || fs.f_type==0x58465342 || fs.f_type==0x9123683e ||
         fs.f_type==0x01021994 || fs.f_type==0x794c7630;
#endif
}
static int private_fd(int fd,int directory_entry) {
  struct stat st;
  REQUIRE(fstat(fd,&st)==0 && st.st_uid==geteuid());
  REQUIRE(directory_entry ? S_ISDIR(st.st_mode) && (st.st_mode&07777)==0700 :
    S_ISREG(st.st_mode) && st.st_nlink==1 && (st.st_mode&07777)==0600);
#ifdef __APPLE__
  acl_t acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);
  if(acl){
    acl_entry_t entry;
    int result=acl_get_entry(acl,ACL_FIRST_ENTRY,&entry);
    acl_free(acl);
    REQUIRE(result!=0);
  }else REQUIRE(errno==ENOENT);
#endif
  return 1;
}
static int still_named(int dir,const char *base,int fd) {
  struct stat a,b;
  return !fstat(fd,&a) && !fstatat(dir,base,&b,AT_SYMLINK_NOFOLLOW) && same_stat(&a,&b);
}
static int identity(int fd,Identity *id) {
  struct stat st;
  REQUIRE(!fstat(fd,&st)&&S_ISDIR(st.st_mode)&&st.st_ino!=0);
  id->volume=(uint64_t)st.st_dev;
  id->file=(uint64_t)st.st_ino;
  return 1;
}
/* Keep the selected root and working subdirectory open. Rewalk from / without
 * following links and compare the entire chain, including mount boundaries. */
static int pin(Claim *c,int initial) {
  char copy[PATH_CAP],*part,*rest;
  int found=0,fd=open("/",DIR_FLAGS);
  REQUIRE(fd>=0 && cwd[0]=='/' && cwd[1]);
  strcpy(copy,cwd+1); rest=copy;
  c->depth=0;
  while((part=strsep(&rest,"/"))!=NULL){
    REQUIRE(*part && strcmp(part,".") && strcmp(part,"..") && c->depth<DEPTH);
    int next=openat(fd,part,DIR_FLAGS);
    close(fd); fd=next;
    Identity *id=&c->chain[c->depth];
    REQUIRE(fd>=0 && identity(fd,id));
    if(expected(*id,expected_root)) {
      REQUIRE(!found && supported(fd));
      found=1;
      c->root=c->depth;
      if(initial)root_fd=dup(fd);
    }
    if(found)REQUIRE(c->chain[c->root].volume==id->volume);
    c->depth++;
  }
  REQUIRE(found && expected(c->chain[c->depth-1],expected_leaf));
  if(initial)leaf_fd=dup(fd);
  close(fd);
  Identity root,leaf;
  return identity(root_fd,&root) && identity(leaf_fd,&leaf) &&
    same(root,c->chain[c->root]) && same(leaf,c->chain[c->depth-1]);
}
static int recheck(void) {
  Claim check=mine;
  REQUIRE(pin(&check,0) && !memcmp(&check,&mine,sizeof mine));
  return 1;
}
static int lock_namespace(void) {
  struct stat st;
  int base=open("/",DIR_FLAGS);
  REQUIRE(base>=0);
#ifdef __APPLE__
  int top=openat(base,"private",DIR_FLAGS);
  close(base);base=top;
  REQUIRE(base>=0 && !fstat(base,&st) && st.st_uid==0 && !(st.st_mode&022));
#endif
  parent=openat(base,"tmp",DIR_FLAGS);
  close(base);
  REQUIRE(parent>=0 && !fstat(parent,&st) && st.st_uid==0 && (st.st_mode&S_ISVTX) && supported(parent));
  snprintf(directory,sizeof directory,OCW_CHECKOUT_SPACE "-%lu",(unsigned long)geteuid());
  /* An older generation may retire its empty namespace while we wait. Never
   * enter a detached directory. The kernel serializes publication and removal. */
  for(unsigned attempt=0;attempt<32;attempt++){
    int created=mkdirat(parent,directory,0700)==0;
    if(!created && errno!=EEXIST)return 0;
    int fd=openat(parent,directory,DIR_FLAGS);
    if(fd<0 && errno==ENOENT)continue;
    REQUIRE(fd>=0 && !flock(fd,LOCK_EX));
    if(!still_named(parent,directory,fd)){close(fd);continue;}
    REQUIRE(private_fd(fd,1)&&supported(fd)&&identity(fd,&mine.space));
    mine.managed=created;
    namespace_fd=fd;
    return 1;
  }
  return 0;
}

/* A supervisor can join only the exact, still-locked parent generation.
 * Admission and the launch barrier both run under the namespace lock. */
static char sponsor[33];
static int sponsor_live(void) {
  char owner_name[48];
  snprintf(owner_name,sizeof owner_name,"lease-%s",sponsor);
  int fd=openat(namespace_fd,owner_name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
  REQUIRE(fd>=0);
  Claim owner;
  int ok=private_fd(fd,0) && still_named(namespace_fd,owner_name,fd) &&
    pread(fd,&owner,sizeof owner,0)==(ssize_t)sizeof owner && valid(&owner) &&
    !strcmp(owner.nonce,sponsor) && same(owner.space,mine.space) &&
    owner.depth==mine.depth && owner.git==mine.git && owner.root==mine.root &&
    !memcmp(owner.chain,mine.chain,sizeof owner.chain) &&
    flock(fd,LOCK_EX|LOCK_NB)<0 && errno==EWOULDBLOCK;
  close(fd);
  return ok;
}
/* Whoever held it is gone: the kernel gave the lock back. */
static int abandoned(int fd) { return flock(fd,LOCK_EX|LOCK_NB)==0; }
/* Nothing is admitted before its whole record is on the disk. A shorter one
 * without a holder never allowed any work. */
static int unfinished(int fd) {
  struct stat st;
  return !fstat(fd,&st) && st.st_size<(off_t)sizeof(Claim) && abandoned(fd);
}
static int compatible(void) {
  int joined=0;
  int scan=openat(namespace_fd,".",DIR_FLAGS);
  REQUIRE(scan>=0);
  DIR *entries=fdopendir(scan);
  REQUIRE(entries);
  unsigned count=0;
  for(;;){
    errno=0;
    struct dirent *entry=readdir(entries);
    if(!entry){REQUIRE(!errno);break;}
    const char *base=entry->d_name;
    if(!strcmp(base,".") || !strcmp(base,".."))continue;
    REQUIRE(++count<=MAX_LEASES && !strncmp(base,"lease-",6) && valid_nonce(base+6));
    int fd=openat(namespace_fd,base,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
    REQUIRE(fd>=0 && private_fd(fd,0) && still_named(namespace_fd,base,fd));
    if(unfinished(fd)){
      REQUIRE(!unlinkat(namespace_fd,base,0));
      close(fd);
      count--;
      continue;
    }
    Claim other;
    char extra;
    REQUIRE(read(fd,&other,sizeof other)==(ssize_t)sizeof other && read(fd,&extra,1)==0);
    close(fd);
    REQUIRE(valid(&other) && same(other.space,mine.space) && !strcmp(base+6,other.nonce));
    /* The last cooperating holder can retire a directory created for this
     * generation. An existing empty directory never conveys that ownership. */
    if(other.managed)mine.managed=1;
    if(sponsor[0] && !strcmp(other.nonce,sponsor)){
      REQUIRE(!joined && sponsor_live());
      joined=1;
      continue;
    }
    /* An unlocked record after a crash is unresolved. Age or a reused PID
     * never proves that a writer or its descendants have exited. The daemon
     * looks for them and then asks for its removal (ADR-0210). */
    if(overlaps(&mine,&other)){closedir(entries);return -1;}
  }
  return closedir(entries)==0 && (!sponsor[0] || joined);
}
static int intact(void){
  Claim saved;
  struct stat st;
  return private_fd(namespace_fd,1) && still_named(parent,directory,namespace_fd) &&
         private_fd(record_fd,0) && still_named(namespace_fd,name,record_fd) &&
         !fstat(record_fd,&st) && st.st_size==(off_t)sizeof saved &&
         pread(record_fd,&saved,sizeof saved,0)==(ssize_t)sizeof saved && !memcmp(&saved,&mine,sizeof mine);
}
static int admit(void) {
  umask(077);
  REQUIRE(geteuid()==getuid() && pin(&mine,1) && valid(&mine) && lock_namespace());
  int free_tree=compatible();
  if(free_tree!=1)return free_tree;
  REQUIRE(recheck());
  record_fd=openat(namespace_fd,name,O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
  REQUIRE(record_fd>=0 && private_fd(record_fd,0) && !flock(record_fd,LOCK_EX|LOCK_NB));
  REQUIRE(write(record_fd,&mine,sizeof mine)==(ssize_t)sizeof mine && !fsync(record_fd));
  REQUIRE(intact() && !flock(namespace_fd,LOCK_UN));
  return 1;
}
/* Systems empty their temporary folder of what nobody used for days. */
static void keep_fresh(void) {
  static time_t last;
  time_t now=time(NULL);
  if(last && now>=last && now-last<3600)return;
  last=now;
  /* When it was made stays readable: the other time is what they look at too. */
  const struct timespec now_only[2]={{0,UTIME_NOW},{0,UTIME_OMIT}};
  (void)futimens(record_fd,now_only);
}
/* Opens a record that nobody holds, under the namespace lock. */
static int leftover(const char *base) {
  if(strncmp(base,"lease-",6) || !valid_nonce(base+6))return -1;
  int fd=openat(namespace_fd,base,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
  if(fd<0)return -1;
  if(private_fd(fd,0) && still_named(namespace_fd,base,fd) && abandoned(fd))return fd;
  close(fd);
  return -1;
}
static int leave_namespace(void) {
  if(mine.managed && still_named(parent,directory,namespace_fd) &&
     unlinkat(parent,directory,AT_REMOVEDIR)<0 && errno!=ENOTEMPTY && errno!=EEXIST)return 0;
  return 1;
}
/* One line for each record without a holder: its generation, when it was made
 * and the root that it covers (0:0 = it cannot be read). */
static int list_leftovers(void) {
  REQUIRE(geteuid()==getuid() && lock_namespace());
  int scan=openat(namespace_fd,".",DIR_FLAGS);
  REQUIRE(scan>=0);
  DIR *entries=fdopendir(scan);
  REQUIRE(entries);
  struct dirent *entry;
  while((entry=readdir(entries))!=NULL){
    int fd=leftover(entry->d_name);
    if(fd<0)continue;
    struct stat st;
    Claim other;
    Identity root={0,0};
    REQUIRE(!fstat(fd,&st));
    if(st.st_size==(off_t)sizeof other && pread(fd,&other,sizeof other,0)==(ssize_t)sizeof other &&
       valid(&other) && !strcmp(entry->d_name+6,other.nonce))root=other.chain[other.root];
#ifdef __APPLE__
    time_t made=st.st_birthtimespec.tv_sec;
#else
    time_t made=st.st_mtime;
#endif
    printf("%s %lld %" PRIu64 ":%" PRIu64 "\n",entry->d_name+6,(long long)made,root.volume,root.file);
    close(fd);
  }
  return closedir(entries)==0 && leave_namespace() && !fflush(stdout);
}
/* Removes the generations on stdin that still have no holder. The daemon has
 * proven that nothing of them is alive. */
static int discard_leftovers(void) {
  REQUIRE(geteuid()==getuid() && lock_namespace());
  char base[48]="lease-";
  while(field(stdin,base+6,33+1)){
    int fd=leftover(base);
    if(fd<0)continue;
    REQUIRE(!unlinkat(namespace_fd,base,0));
    close(fd);
    printf("%s\n",base+6);
  }
  return leave_namespace() && !fflush(stdout);
}
static int retire(void) {
  REQUIRE(!flock(namespace_fd,LOCK_EX) && intact());
  REQUIRE(!unlinkat(namespace_fd,name,0));
  return leave_namespace();
}
/* Whoever ends every process of the app, or of its terminal, must not end the
 * one that gives the folder back. It ends with its pipe or its writer. */
static void heed(void (*how)(int)) {
  const int asked[]={SIGTERM,SIGINT,SIGHUP,SIGQUIT};
  for(size_t i=0;i<sizeof asked/sizeof *asked;i++)signal(asked[i],how);
}

/* The adapter gets its own non-reclaimable record. Both records must overlap
 * exactly while the parent is live. Once admitted, neither launcher death nor
 * an inherited stdio endpoint decides when the adapter record can go away. */
enum { CONTROL=3, MAX_FIELDS=8192, MAX_PAYLOAD=1024*1024 };
static char *arguments[MAX_FIELDS+1], *environment[MAX_FIELDS+1], launch_data[MAX_PAYLOAD];
static int read_exact(int fd, char *p, size_t n) {
  while(n){
    ssize_t got=read(fd,p,n);
    if(got<0 && errno==EINTR)continue;
    REQUIRE(got>0);
    p+=got;n-=(size_t)got;
  }
  return 1;
}
static int instruction(void){
  uint32_t length;
  REQUIRE(read_exact(CONTROL,(char *)&length,sizeof length));
  /* All currently supported executables have little-endian targets. */
  REQUIRE(length && length<=MAX_PAYLOAD && read_exact(CONTROL,launch_data,length));
  char *field_start=launch_data, *end=launch_data+length;
  size_t argc=0,envc=0;
  int in_env=0;
  while(field_start<end){
    char *nul=memchr(field_start,0,(size_t)(end-field_start));
    REQUIRE(nul && nul>field_start);
    if(!in_env && *field_start=='E' && field_start+1==nul)in_env=1;
    else if(in_env){
      char *equals=strchr(field_start+1,'=');
      REQUIRE(*field_start=='V' && envc<MAX_FIELDS && equals && equals>field_start+1);
      environment[envc++]=field_start+1;
    }else{
      REQUIRE(*field_start=='A' && argc<MAX_FIELDS);
      arguments[argc++]=field_start+1;
    }
    field_start=nul+1;
  }
  return in_env && argc && arguments[0][0]=='/';
}

#if defined(__APPLE__)
/* Darwin has no child subreaper and NOTE_TRACK is unsupported. Watch the
 * stopped launch before exec. Associate every fork with owned process handles.
 * A child that ended before it could be watched is not a failure: adapters start
 * short-lived programs all the time (ADR-0133). Anything it left behind keeps
 * the extra task-held send right, which follows fork, exec and detached process
 * groups, so the record is released only when every watched process has exited,
 * the group is empty and that right is gone. */
#include <mach/mach.h>
#include <libproc.h>
#include <sys/event.h>
enum { MAX_WATCHES=1024 };
typedef struct { pid_t pid; uint64_t sec,usec; } Watch;
static Watch watches[MAX_WATCHES];
static int queue_fd=-1;
static unsigned active_count;
static mach_port_t marker_port;
static int marker_held(void) {
  mach_port_status_t state;
  mach_msg_type_number_t count=MACH_PORT_RECEIVE_STATUS_COUNT;
  if(mach_port_get_attributes(mach_task_self(),marker_port,MACH_PORT_RECEIVE_STATUS,
                             (mach_port_info_t)&state,&count)!=KERN_SUCCESS)return -1;
  return state.mps_srights?1:0;
}
static int prepare_monitor(void) {
  /* Only an unused Mach RPC slot in this dedicated helper. Leave all
   * installed handlers intact, never attach to an existing process. */
  exception_mask_t masks[EXC_TYPES_COUNT];
  mach_port_t ports[EXC_TYPES_COUNT];
  exception_behavior_t behavior[EXC_TYPES_COUNT];
  thread_state_flavor_t flavor[EXC_TYPES_COUNT];
  mach_msg_type_number_t count=EXC_TYPES_COUNT;
  mach_port_t self=mach_task_self();
  REQUIRE(task_get_exception_ports(self,EXC_MASK_RPC_ALERT,masks,&count,ports,behavior,flavor)==KERN_SUCCESS);
  for(unsigned i=0;i<count;i++)REQUIRE(ports[i]==MACH_PORT_NULL);
  REQUIRE(mach_port_allocate(self,MACH_PORT_RIGHT_RECEIVE,&marker_port)==KERN_SUCCESS);
  REQUIRE(mach_port_insert_right(self,marker_port,marker_port,MACH_MSG_TYPE_MAKE_SEND)==KERN_SUCCESS);
  REQUIRE(task_set_exception_ports(self,EXC_MASK_RPC_ALERT,marker_port,EXCEPTION_DEFAULT,THREAD_STATE_NONE)==KERN_SUCCESS);
  queue_fd=kqueue();
  return queue_fd>=0 && fcntl(queue_fd,F_SETFD,FD_CLOEXEC)==0;
}
enum { FAILED=0, WATCHED=1, KNOWN=2, GONE=3 };
/* A child can belong to root (ps, top and sudo are setuid), so its parent comes
 * from the record every user may read. Its start time is private then: 0. */
static int process_key(pid_t pid,Watch *out,uint32_t *owner) {
  struct proc_bsdshortinfo info;
  struct proc_bsdinfo times;
  errno=0;
  if(proc_pidinfo(pid,PROC_PIDT_SHORTBSDINFO,0,&info,sizeof info)!=(int)sizeof info)
    return errno==ESRCH?GONE:FAILED;
  REQUIRE(info.pbsi_pid==(uint32_t)pid);
  *out=(Watch){pid,0,0};
  *owner=info.pbsi_ppid;
  if(proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&times,sizeof times)==(int)sizeof times){
    out->sec=times.pbi_start_tvsec;
    out->usec=times.pbi_start_tvusec;
  }
  return WATCHED;
}
static int same_process(const Watch *a,const Watch *b) {
  return a->pid==b->pid && (!a->sec || !b->sec || (a->sec==b->sec && a->usec==b->usec));
}
/* The owner itself may end meanwhile, which hands its child to launchd (1). */
static int owned(uint32_t parent_pid,pid_t owner) { return parent_pid==(uint32_t)owner || parent_pid==1; }
static int follow_fork(pid_t owner);
static int watch_process(pid_t pid,pid_t owner) {
  Watch key,again;
  uint32_t parent_pid;
  REQUIRE(pid>0);
  int found=process_key(pid,&key,&parent_pid);
  if(found!=WATCHED)return found;
  if(!owned(parent_pid,owner))return GONE;
  Watch *slot=NULL;
  for(unsigned i=0;i<MAX_WATCHES;i++){
    Watch *w=&watches[i];
    if(w->pid==pid)return same_process(w,&key)?KNOWN:FAILED;
    if(!w->pid && !slot)slot=w;
  }
  REQUIRE(slot);
  struct kevent change;
  EV_SET(&change,(uintptr_t)pid,EVFILT_PROC,EV_ADD|EV_ENABLE|EV_CLEAR,NOTE_FORK|NOTE_EXIT,0,slot);
  if(kevent(queue_fd,&change,1,NULL,0,NULL)<0)return errno==ESRCH?GONE:FAILED;
  /* The handle now holds one process. Make sure it is the one that was found. */
  found=process_key(pid,&again,&parent_pid);
  if(found==FAILED)return FAILED;
  if(found==GONE || !owned(parent_pid,owner) || !same_process(&key,&again)){
    EV_SET(&change,(uintptr_t)pid,EVFILT_PROC,EV_DELETE,0,0,NULL);
    return kevent(queue_fd,&change,1,NULL,0,NULL)==0 || errno==ENOENT ? GONE : FAILED;
  }
  *slot=key;
  active_count++;
  /* It may have forked before the handle existed. */
  return follow_fork(pid)?WATCHED:FAILED;
}
static int begin_monitor(pid_t pid) {
  REQUIRE(task_set_exception_ports(mach_task_self(),EXC_MASK_RPC_ALERT,MACH_PORT_NULL,
                                   EXCEPTION_DEFAULT,THREAD_STATE_NONE)==KERN_SUCCESS);
  REQUIRE(mach_port_deallocate(mach_task_self(),marker_port)==KERN_SUCCESS && marker_held()==1);
  return watch_process(pid,getpid())==WATCHED;
}
static int follow_fork(pid_t owner) {
  pid_t children[MAX_WATCHES];
  int bytes=proc_listpids(PROC_PPID_ONLY,(uint32_t)owner,children,sizeof children);
  REQUIRE(bytes>=0 && bytes<(int)sizeof children && !(bytes%sizeof(pid_t)));
  for(int i=0;i<bytes/(int)sizeof(pid_t);i++)REQUIRE(watch_process(children[i],owner)!=FAILED);
  return 1;
}
static int monitor_step(void) {
  struct timespec now={0,0};
  struct kevent events[64];
  for(;;){
    int n=kevent(queue_fd,NULL,0,events,64,&now);
    if(n<0 && errno==EINTR)continue;
    REQUIRE(n>=0);
    if(!n)return 1;
    for(int i=0;i<n;i++){
      struct kevent *event=&events[i];
      Watch *w=event->udata;
      REQUIRE(w && event->filter==EVFILT_PROC && !(event->flags&EV_ERROR) &&
              w->pid>0 && (uintptr_t)w->pid==event->ident);
      if(event->fflags&NOTE_FORK)REQUIRE(follow_fork(w->pid));
      if(event->fflags&NOTE_EXIT){
        w->pid=0;
        active_count--;
      }
    }
  }
}
static int quiescent(pid_t leader) {
  /* An exec or an inherited descriptor may drop one signal. Success still
   * requires exit from every watched handle and the kernel task references. */
  if(active_count || marker_held()!=0)return 0;
  pid_t remaining[2];
  return proc_listpids(PROC_PGRP_ONLY,(uint32_t)leader,remaining,sizeof remaining)==0;
}
#else
#include <sys/prctl.h>
static int prepare_monitor(void) {
  int enabled=0;
  return prctl(PR_SET_CHILD_SUBREAPER,1)==0 && prctl(PR_GET_CHILD_SUBREAPER,&enabled)==0 && enabled;
}
static int begin_monitor(pid_t pid) {return pid>0;}
static int monitor_step(void) {return 1;}
/* Called only after waitpid(-1) reported ECHILD, including every adopted
 * grandchild even if it detached or changed its process group. */
static int quiescent(pid_t leader) {return leader>0;}
#endif

static int watch_writer(pid_t pid,int *result) {
  int fd=CONTROL,reaped=0;
  for(;;){
    keep_fresh();
    REQUIRE(monitor_step());
    for(;;){
      int status;
      pid_t ended=waitpid(-1,&status,WNOHANG);
      if(ended<0 && errno==EINTR)continue;
      if(ended<0){
        REQUIRE(errno==ECHILD && reaped);
        if(quiescent(pid))return 1;
        break;
      }
      if(!ended)break;
      if(ended==pid){
        reaped=1;
        *result=WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);
      }
    }
    struct pollfd events[]={{fd,POLLIN,0}
#ifdef __APPLE__
      ,{queue_fd,POLLIN,0}
#endif
    };
    int ready=poll(events,sizeof events/sizeof events[0],20);
    if(ready<0 && errno==EINTR)continue;
    REQUIRE(ready>=0);
    if(ready>0 && events[0].revents){
      char signal_request;
      ssize_t count=read(fd,&signal_request,1);
      if(count<0 && errno==EINTR)continue;
      if(count<=0){fd=-1;continue;}
      /* Only a direct unreaped child can be signalled. Its kernel pid cannot
       * be reused until the wait above. A descendant may exit independently. */
      REQUIRE(signal_request=='T' || signal_request=='K');
      if(!reaped)REQUIRE(!kill(pid,signal_request=='T'?SIGTERM:SIGKILL) || errno==ESRCH);
    }
  }
}

static int run_writer(int *result,mode_t mask) {
  int barrier[2];
  /* Preparation failure precedes any fork. Refuse this launch without leaving
   * an unresolved child record when there cannot have been a writer. */
  if(!prepare_monitor() || pipe(barrier))return 1;
  pid_t pid=fork();
  if(pid<0)return 1;
  if(!pid){
    char go;
    close(barrier[1]);
    close(CONTROL);
    if(setpgid(0,0) || !read_exact(barrier[0],&go,1) || go!='G')_exit(125);
    close(barrier[0]);
    if(!recheck() || fchdir(leaf_fd))_exit(125);
    close(root_fd);close(leaf_fd);
    signal(SIGPIPE,SIG_DFL);
    heed(SIG_DFL);
    umask(mask);
    execve(arguments[0],arguments,environment);
    _exit(127);
  }
  close(barrier[0]);
  close(STDIN_FILENO);close(STDOUT_FILENO);close(STDERR_FILENO);
  struct pollfd control={CONTROL,POLLIN,0};
  /* Before permission to exec, EOF or a stop request cancels the launch.
   * A failed supervisor releases no ambiguous record. */
  int ok=begin_monitor(pid) && !flock(namespace_fd,LOCK_EX) &&
    intact() && recheck() && sponsor_live() && !poll(&control,1,0);
  if(ok)ok=write(barrier[1],"G",1)==1;
  close(barrier[1]);
  REQUIRE(!flock(namespace_fd,LOCK_UN));
  if(!ok){
    int status;
    REQUIRE(waitpid(pid,&status,0)==pid);
    return 1;
  }
  return watch_writer(pid,result);
}

static int supervise(void) {
  mode_t mask=umask(077);
  signal(SIGPIPE,SIG_IGN);
  heed(SIG_IGN);
  FILE *control=fdopen(CONTROL,"r");
  if(!control || setvbuf(control,NULL,_IONBF,0) || !read_request(control) ||
     !field(control,sponsor,sizeof sponsor) || !valid_nonce(sponsor) || admit()!=1)return 125;
  int result=125;
  if(write(CONTROL,"P",1)==1 && instruction() && !run_writer(&result,mask))return 125;
  if(!intact() || !recheck() || !retire())return 125;
  (void)write(CONTROL,"Q",1);
  return result;
}
#else
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <shlobj.h>
#include <io.h>
#include <fcntl.h>
#include <wchar.h>
#include <initguid.h>
#include <knownfolders.h>

static HANDLE gate,root_handle,leaf_handle,space_handle,lease_handle;
static WCHAR space[PATH_CAP],lease[PATH_CAP];
static PSECURITY_DESCRIPTOR descriptor;
static PSID principal;
static SECURITY_ATTRIBUTES security;
static int ownership(HANDLE handle,SE_OBJECT_TYPE type) {
  PSID owner=NULL;
  PACL acl=NULL;
  PSECURITY_DESCRIPTOR sd=NULL;
  REQUIRE(GetSecurityInfo(handle,type,OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,
                          &owner,NULL,&acl,NULL,&sd)==ERROR_SUCCESS);
  ACCESS_ALLOWED_ACE *entry=NULL;
  int result=owner && EqualSid(principal,owner) && acl && acl->AceCount==1 &&
    GetAce(acl,0,(void**)&entry) && entry->Header.AceType==ACCESS_ALLOWED_ACE_TYPE &&
    EqualSid(principal,&entry->SidStart);
  LocalFree(sd);
  return result;
}
static int private_scope(void) {
  HANDLE token;
  DWORD length=0;
  REQUIRE(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token));
  GetTokenInformation(token,TokenUser,NULL,0,&length);
  REQUIRE(length>0 && length<=65536);
  TOKEN_USER *user=malloc(length);
  REQUIRE(user && GetTokenInformation(token,TokenUser,user,length,&length));
  CloseHandle(token);
  principal=user->User.Sid;
  LPWSTR sid=NULL;
  REQUIRE(ConvertSidToStringSidW(principal,&sid));
  WCHAR sddl[512],label[512];
  REQUIRE(swprintf(sddl,512,L"O:%lsD:P(A;;GA;;;%ls)",sid,sid)>0);
  REQUIRE(swprintf(label,512,L"Global\\OCW-checkout-v1-%ls",sid)>0);
  REQUIRE(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl,SDDL_REVISION_1,&descriptor,NULL));
  LocalFree(sid);
  security.nLength=sizeof security;
  security.lpSecurityDescriptor=descriptor;
  security.bInheritHandle=FALSE;
  gate=CreateMutexW(&security,FALSE,label);
  REQUIRE(gate && ownership(gate,SE_KERNEL_OBJECT));
  DWORD lock=WaitForSingleObject(gate,5000);
  REQUIRE(lock==WAIT_OBJECT_0 || lock==WAIT_ABANDONED);
  PWSTR local=NULL;
  REQUIRE(SUCCEEDED(SHGetKnownFolderPath(&FOLDERID_LocalAppData,KF_FLAG_DEFAULT,NULL,&local)));
  int n=swprintf(space,PATH_CAP,L"%ls\\ocw-checkout-v1",local);
  CoTaskMemFree(local);
  REQUIRE(n>0 && n<PATH_CAP-64);
  return 1;
}
static int inspect_handle(HANDLE h,const WCHAR *path,int directory_entry,Identity *id) {
  BY_HANDLE_FILE_INFORMATION info;
  WCHAR actual[PATH_CAP];
  REQUIRE(h!=INVALID_HANDLE_VALUE && GetFileInformationByHandle(h,&info));
  REQUIRE(!(info.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT));
  REQUIRE(!!(info.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)==directory_entry);
  REQUIRE(directory_entry || info.nNumberOfLinks==1);
  DWORD len=GetFinalPathNameByHandleW(h,actual,PATH_CAP,FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);
  REQUIRE(len>4 && len<PATH_CAP && !wcsncmp(actual,L"\\\\?\\",4) && !_wcsicmp(actual+4,path));
  if(id){
    id->volume=info.dwVolumeSerialNumber;
    id->file=((uint64_t)info.nFileIndexHigh<<32)|info.nFileIndexLow;
    REQUIRE(id->file!=0);
  }
  return 1;
}
static HANDLE open_directory(const WCHAR *path) {
  return CreateFileW(path,FILE_READ_ATTRIBUTES|READ_CONTROL,FILE_SHARE_READ|FILE_SHARE_WRITE,
                     NULL,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_BACKUP_SEMANTICS,NULL);
}
static int local_ntfs(const WCHAR *path) {
  WCHAR root[]={path[0],L':',L'\\',0},fs[32];
  return path[0] && path[1]==L':' && path[2]==L'\\' && path[3] &&
    GetDriveTypeW(root)==DRIVE_FIXED && GetVolumeInformationW(root,NULL,0,NULL,NULL,NULL,fs,32) &&
    !_wcsicmp(fs,L"NTFS");
}
static int pin(Claim *c,int initial) {
  WCHAR path[PATH_CAP];
  REQUIRE(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,cwd,-1,path,PATH_CAP)>0 && local_ntfs(path));
  int found=0;
  c->depth=0;
  for(WCHAR *end=path+3;;end++){
    if(*end && *end!=L'\\')continue;
    int leaf=!*end;
    *end=0;
    REQUIRE(c->depth<DEPTH);
    Identity *id=&c->chain[c->depth];
    HANDLE h=open_directory(path);
    REQUIRE(inspect_handle(h,path,1,id));
    if(expected(*id,expected_root)){
      REQUIRE(!found);
      found=1;
      c->root=c->depth;
      if(initial)root_handle=h;
    }
    if(leaf && initial)leaf_handle=h;
    if(h!=leaf_handle && h!=root_handle)CloseHandle(h);
    c->depth++;
    if(leaf)break;
    *end=L'\\';
  }
  return found && expected(c->chain[c->depth-1],expected_leaf);
}
static int recheck(void) {
  Claim current=mine;
  return pin(&current,0) && !memcmp(&current,&mine,sizeof mine);
}
static int read_record(HANDLE fd,const WCHAR *path,Claim *out) {
  LARGE_INTEGER size,zero;
  zero.QuadPart=0;
  DWORD n=0;
  REQUIRE(inspect_handle(fd,path,0,NULL)&&ownership(fd,SE_FILE_OBJECT));
  REQUIRE(GetFileSizeEx(fd,&size) && size.QuadPart==(LONGLONG)sizeof *out);
  REQUIRE(SetFilePointerEx(fd,zero,NULL,FILE_BEGIN) && ReadFile(fd,out,sizeof *out,&n,NULL));
  return n==sizeof *out && valid(out);
}
static int compatible(void) {
  WCHAR path[PATH_CAP];
  WIN32_FIND_DATAW info;
  REQUIRE(swprintf(path,PATH_CAP,L"%ls\\*",space)>0);
  HANDLE it=FindFirstFileW(path,&info);
  if(it==INVALID_HANDLE_VALUE)return GetLastError()==ERROR_FILE_NOT_FOUND;
  unsigned count=0;
  do{
    if(!wcscmp(info.cFileName,L".") || !wcscmp(info.cFileName,L".."))continue;
    REQUIRE(++count<=MAX_LEASES && !wcsncmp(info.cFileName,L"lease-",6) && wcslen(info.cFileName)==38);
    REQUIRE(swprintf(path,PATH_CAP,L"%ls\\%ls",space,info.cFileName)>0);
    HANDLE h=CreateFileW(path,GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                         NULL,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,NULL);
    Claim other;
    REQUIRE(read_record(h,path,&other));
    CloseHandle(h);
    WCHAR expected_name[48];
    REQUIRE(swprintf(expected_name,48,L"lease-%hs",other.nonce)>0 && !wcscmp(info.cFileName,expected_name));
    if(overlaps(&mine,&other)){FindClose(it);return -1;}
  }while(FindNextFileW(it,&info));
  REQUIRE(GetLastError()==ERROR_NO_MORE_FILES);
  FindClose(it);
  return 1;
}
static int intact(void) {
  Claim saved;
  return inspect_handle(space_handle,space,1,NULL) && ownership(space_handle,SE_FILE_OBJECT) &&
    read_record(lease_handle,lease,&saved) && !memcmp(&saved,&mine,sizeof saved);
}
static int admit(void) {
  REQUIRE(pin(&mine,1) && valid(&mine) && private_scope() && local_ntfs(space));
  /* Resolve the known location component by component before creating anything.
   * Refuse redirection through a junction or any other reparse point. */
  for(WCHAR *end=space+3;*end;end++){
    if(*end!=L'\\')continue;
    *end=0;
    HANDLE h=open_directory(space);
    REQUIRE(inspect_handle(h,space,1,NULL));
    *end=L'\\';
    /* Keep the path components pinned without FILE_SHARE_DELETE until exit. */
  }
  REQUIRE(CreateDirectoryW(space,&security) || GetLastError()==ERROR_ALREADY_EXISTS);
  space_handle=open_directory(space);
  REQUIRE(inspect_handle(space_handle,space,1,NULL) && ownership(space_handle,SE_FILE_OBJECT));
  int free_tree=compatible();
  if(free_tree!=1)return free_tree;
  REQUIRE(recheck() && swprintf(lease,PATH_CAP,L"%ls\\%hs",space,name)>0);
  lease_handle=CreateFileW(lease,GENERIC_READ|GENERIC_WRITE|DELETE,FILE_SHARE_READ,
                           &security,CREATE_NEW,FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  REQUIRE(lease_handle!=INVALID_HANDLE_VALUE);
  OVERLAPPED range={0};
  range.Offset=sizeof mine;
  REQUIRE(LockFileEx(lease_handle,LOCKFILE_EXCLUSIVE_LOCK|LOCKFILE_FAIL_IMMEDIATELY,0,1,0,&range));
  DWORD written;
  REQUIRE(WriteFile(lease_handle,&mine,sizeof mine,&written,NULL) && written==sizeof mine &&
          FlushFileBuffers(lease_handle) && intact());
  return ReleaseMutex(gate);
}
static int retire(void) {
  DWORD lock=WaitForSingleObject(gate,5000);
  REQUIRE((lock==WAIT_OBJECT_0||lock==WAIT_ABANDONED) && intact());
  FILE_DISPOSITION_INFO remove_entry={TRUE};
  REQUIRE(SetFileInformationByHandle(lease_handle,FileDispositionInfo,&remove_entry,sizeof remove_entry));
  CloseHandle(lease_handle);
  return ReleaseMutex(gate);
}
#endif

int main(int argc,char **argv) {
#ifndef _WIN32
  if(argc==2 && !strcmp(argv[1],"--writer"))return supervise();
  if(argc==2 && !strcmp(argv[1],"--leftovers"))return list_leftovers()?0:2;
  if(argc==2 && !strcmp(argv[1],"--discard"))return discard_leftovers()?0:2;
#else
  (void)argv;
#endif
  if(argc!=1)return 2;
#ifdef _WIN32
  _setmode(_fileno(stdin),_O_BINARY);
  _setmode(_fileno(stdout),_O_BINARY);
#else
  heed(SIG_IGN);
  signal(SIGPIPE,SIG_IGN);
  if(setvbuf(stdin,NULL,_IONBF,0))return 2;
#endif
  if(!read_request(stdin))return 2;
  int admitted=admit();
  if(admitted!=1){publish(admitted<0?'B':'X');return 2;}
  /* A daemon that died while it was answered ends the lease as its EOF does. */
  if(fputs(OCW_CHECKOUT_BUILD "\n",stdout)==EOF || fflush(stdout))return retire()?0:2;
  int armed=0;
  for(;;){
#ifndef _WIN32
    struct pollfd input={STDIN_FILENO,POLLIN,0};
    int ready;
    do {
      keep_fresh();
      ready=poll(&input,1,20000);
    } while(!ready || (ready<0 && errno==EINTR));
#endif
    int cmd=getchar();
    /* D reserves the daemon's own lifetime. Independent supervised writers
     * publish their overlapping records before exec. Plain A is the legacy
     * arm and still cannot be recovered from EOF. */
    if(cmd=='R'||(cmd==EOF&&!armed))return retire()?0:2;
    if(cmd==EOF && armed==2)return intact() && recheck() && retire()?0:2;
    if(cmd!='P'&&cmd!='A'&&cmd!='D')return 2;
    int ok=intact() && recheck();
    if(cmd!='P'){
      if(armed)return 2;
      if(ok)armed=cmd=='D'?2:1;
    }
    if(!publish(ok?'Y':'X'))return armed!=1 && retire()?0:2;
  }
}

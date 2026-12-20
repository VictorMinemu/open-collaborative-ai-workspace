/* One request on private inherited pipes. All paths, identity chains and raw
 * bytes stay on the device. The daemon decides consent, hashes and journaling.
 * Frames are u32be length + data. Never resolve a command or a plugin. */
#include "ops.h"

enum { INVALID=10, UNSUPPORTED=11, CONFLICT=12, ABSENT=13, LIMIT=14, BUSY=15, IO=16 };
enum { MAX_BODY=1048576, MAX_PATH_BYTES=4096, MAX_CHAIN=8192, MAX_NODES=2000 };
#define require(v,err) do{if(!(v))exit(err);}while(0)
#define SAME(a,b) ((a).st_dev==(b).st_dev && (a).st_ino==(b).st_ino)
#define EQ(a,b) (strcmp(a,b)==0)
#define DIRFLAGS (O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)

static unsigned char body[MAX_BODY+1];
static size_t field(void *buf,size_t cap,int string) {
  unsigned char head[4];
  require(fread(head,1,4,stdin)==4,INVALID);
  uint32_t n=((uint32_t)head[0]<<24)|((uint32_t)head[1]<<16)|((uint32_t)head[2]<<8)|head[3];
  require(n<cap && fread(buf,1,n,stdin)==n,INVALID);
  if(string) require(memchr(buf,0,n)==NULL,INVALID);
  ((unsigned char*)buf)[n]=0;
  return n;
}
#define text(b) field(b,sizeof(b),1)

static int valid(const char *s){
  return *s && !EQ(s,".") && !EQ(s,"..") && !strpbrk(s,"/\\:\r\n") && strlen(s)<=255;
}
static void append_id(char *chain,const struct stat *s){
  size_t n=strlen(chain);
  int len=snprintf(chain+n,MAX_CHAIN-n,"%s%llx.%llx",n?"/":"",
    (unsigned long long)s->st_dev,(unsigned long long)s->st_ino);
  require(len>0 && (size_t)len<MAX_CHAIN-n,LIMIT);
}
static void exact_case(int dir,const char *name){
#ifdef __APPLE__
  int fd=openat(dir,".",DIRFLAGS);
  require(fd>=0,IO);
  DIR *d=fdopendir(fd);
  require(d,IO);
  struct dirent *ent;
  int found=0,count=0;
  while((ent=readdir(d))){
    if(EQ(ent->d_name,name)){found=1;break;}
    require(++count<=MAX_NODES+2,LIMIT);
  }
  closedir(d);
  require(found,CONFLICT);
#else
  (void)dir;(void)name;
#endif
}
/* Cross volume boundaries only in the trusted absolute prefix. The complete
 * device/inode chain (including every ancestor) is compared on each call. */
static int pin(const char *path,char *chain){
  char copy[MAX_PATH_BYTES];
  require(path[0]=='/'&&path[1]&&strlen(path)<sizeof copy,INVALID);
  strcpy(copy,path+1);
  int dir=open("/",DIRFLAGS);
  require(dir>=0,IO);
  char *part,*rest=copy;
  chain[0]=0;
  while((part=strsep(&rest,"/"))){
    require(valid(part),INVALID);
    int fd=openat(dir,part,DIRFLAGS);
    require(fd>=0,CONFLICT);
    struct stat st;
    require(!fstat(fd,&st)&&S_ISDIR(st.st_mode),CONFLICT);
    append_id(chain,&st);
    close(dir);dir=fd;
  }
  return dir;
}
static void sync_move(int src,const char *from,int dst,const char *to);
struct prefix_guard { int vault; const char *parents,*slot; };
/* For a reviewed addition the existing prefix must be identical and all
 * following components must be new. Move private directories exclusively
 * so even a replacement between creation and open is detected by identity. */
static int walk_parent(int root,const char *rel,char *leaf,char *chain,int create,const struct prefix_guard *guard){
  char copy[513],*rest=copy,*part;
  require(strlen(rel)<sizeof copy,INVALID);
  strcpy(copy,rel);
  int dir=dup(root),depth=0,extending=0;
  require(dir>=0,IO);
  chain[0]=0;
  while((part=strsep(&rest,"/"))){
    require(valid(part)&&++depth<=32,INVALID);
    if(!rest){
      require(!guard||extending||EQ(chain,guard->parents),CONFLICT);
      strcpy(leaf,part);return dir;
    }
    int next=below(dir,part,DIRFLAGS,0);
    struct stat private_dir={0};
    if(guard){
      if(extending||EQ(chain,guard->parents)){
        require(next<0&&errno==ENOENT,CONFLICT);
        extending=1;
        char stage[64];
        snprintf(stage,sizeof stage,"%s.dir",guard->slot);
        require(!mkdirat(guard->vault,stage,0700),CONFLICT);
        int held=below(guard->vault,stage,DIRFLAGS,0);
        require(held>=0&&!fstat(held,&private_dir)&&private_dir.st_uid==geteuid()
          &&!(private_dir.st_mode&077)&&!fsync(held),CONFLICT);
        sync_move(guard->vault,stage,dir,part);
        next=below(dir,part,DIRFLAGS,0);
        close(held);
      }else require(next>=0,CONFLICT);
    }else if(next<0 && errno==ENOENT && create){
      require(!mkdirat(dir,part,0700)&&!fsync(dir),CONFLICT);
      next=below(dir,part,DIRFLAGS,0);
    }
    require(next>=0,errno==ENOENT?ABSENT:CONFLICT);
    exact_case(dir,part);
    struct stat st;
    require(!fstat(next,&st)&&S_ISDIR(st.st_mode),CONFLICT);
    if(extending)require(SAME(private_dir,st),CONFLICT);
    append_id(chain,&st);
    if(guard&&!extending){
      size_t size=strlen(chain);
      require(!strncmp(chain,guard->parents,size)&&(!guard->parents[size]||guard->parents[size]=='/'),CONFLICT);
    }
    close(dir);dir=next;
  }
  exit(INVALID);
  return -1; /* Some C libraries do not declare exit as noreturn. */
}
static int parent_for(int root,const char *rel,char *leaf,char *chain,int create){
  return walk_parent(root,rel,leaf,chain,create,NULL);
}
static int open_regular(int dir,const char *name,struct stat *out,int mutation){
  struct stat st;
  if(fstatat(dir,name,&st,AT_SYMLINK_NOFOLLOW))exit(errno==ENOENT?ABSENT:CONFLICT);
  require(S_ISREG(st.st_mode)&&st.st_nlink==1&&!(st.st_mode&07000),CONFLICT);
  exact_case(dir,name);
  int fd=below(dir,name,O_RDONLY|O_NONBLOCK,0);
  require(fd>=0&&!fstat(fd,out)&&SAME(st,*out)&&out->st_nlink==1,CONFLICT);
  if(mutation)require(out->st_uid==geteuid() && plain_metadata(fd),UNSUPPORTED);
  return fd;
}
static void stable(int dir,const char *name,int fd,struct stat st){
  struct stat a,b;
  require(!fstat(fd,&a)&&!fstatat(dir,name,&b,AT_SYMLINK_NOFOLLOW)&&SAME(a,b)&&SAME(st,a)
    && a.st_nlink==1 && st.st_size==a.st_size && a.st_mode==st.st_mode
    && MTIME(a).tv_sec==MTIME(st).tv_sec && MTIME(a).tv_nsec==MTIME(st).tv_nsec
    && CTIME(a).tv_sec==CTIME(st).tv_sec && CTIME(a).tv_nsec==CTIME(st).tv_nsec,CONFLICT);
}
static void sync_move(int src,const char *from,int dst,const char *to){
  require(exclusive(src,from,dst,to)==0,errno==EEXIST||errno==ENOENT?CONFLICT:UNSUPPORTED);
  require(!fsync(src)&&!fsync(dst),IO);
}
static void emit(const char *id,const char *parent,unsigned mode,size_t n){
  require(printf("OCW1 %s %s %u %zu\n",*id?id:"-",*parent?parent:"-",mode,n)>0,IO);
  require(fwrite(body,1,n,stdout)==n && !fflush(stdout),IO);
}
static void create_file(int dir,const char *name,size_t n,unsigned mode){
  int fd=below(dir,name,O_CREAT|O_EXCL|O_WRONLY,0600);
  require(fd>=0,errno==EEXIST?CONFLICT:IO);
  size_t off=0;
  while(off<n){
    ssize_t wrote=write(fd,body+off,n-off);
    require(wrote>0,IO);off+=(size_t)wrote;
  }
  require((mode&~0777U)==0&&(mode&0400)&&plain_metadata(fd),UNSUPPORTED);
  require(!fchmod(fd,mode)&&!fsync(fd)&&!close(fd)&&!fsync(dir),IO);
}
static void probe(int vault,const char *slot){
  char a[64],b[64];
  snprintf(a,sizeof a,".ocw-probe-a-%s",slot);
  snprintf(b,sizeof b,".ocw-probe-b-%s",slot);
  create_file(vault,a,0,0600);
  create_file(vault,b,0,0600);
  require(exclusive(vault,a,vault,b)<0&&errno==EEXIST,UNSUPPORTED);
  /* The volume under test is the same one as the selected root. Never
   * publish or remove a probe name in a user-visible tree. */
  char c[64];snprintf(c,sizeof c,".ocw-probe-c-%s",slot);
  sync_move(vault,a,vault,c);
  sync_move(vault,c,vault,a);
  require(!unlinkat(vault,a,0)&&!unlinkat(vault,b,0)&&!fsync(vault),IO);
}
/* Only a stopped private installation can use this operation. Leave its
 * two identity anchors in place so a crash can resume without trusting a
 * recreated path. Walk twice and refuse an unknown entry before removal. */
static void clear_private(int fd,unsigned depth,unsigned *budget,int apply){
  require(depth<=32,LIMIT);
  int scan=below(fd,".",DIRFLAGS,0);
  require(scan>=0,IO);
  DIR *d=fdopendir(scan);
  require(d,IO);
  for(;;){
    errno=0;
    struct dirent *e=readdir(d);
    if(!e){require(!errno,IO);break;}
    const char *name=e->d_name;
    if(EQ(name,".")||EQ(name,".."))continue;
    require(*budget>0,LIMIT);(*budget)--;
    struct stat initial,st,final;
    require(valid(name)&&!fstatat(fd,name,&initial,AT_SYMLINK_NOFOLLOW)
      &&initial.st_uid==geteuid()&&!(initial.st_mode&07000),CONFLICT);
    int dir=S_ISDIR(initial.st_mode);
    require(dir||(S_ISREG(initial.st_mode)&&initial.st_nlink==1),CONFLICT);
    int child=below(fd,name,dir?DIRFLAGS:O_RDONLY|O_NONBLOCK,0);
    require(child>=0&&!fstat(child,&st)&&SAME(st,initial)&&plain_metadata(child),CONFLICT);
    if(dir)clear_private(child,depth+1,budget,apply);
    else stable(fd,name,child,initial);
    require(!fstatat(fd,name,&final,AT_SYMLINK_NOFOLLOW)&&SAME(st,final),CONFLICT);
    if(apply)require(!unlinkat(fd,name,dir?AT_REMOVEDIR:0),IO);
    require(!close(child),IO);
  }
  require(!closedir(d)&&(!apply||!fsync(fd)),IO);
}
static void retire_private(const char *base,const char *store,const char *nonce,int root,int vault){
  char work[96],private_vault[96];
  snprintf(work,sizeof work,"/folder-service/copies/%s/work",nonce);
  snprintf(private_vault,sizeof private_vault,"/folder-service/copies/%s/vault",nonce);
  require(strlen(base)>strlen(work),INVALID);
  size_t prefix=strlen(base)-strlen(work);
  require(EQ(base+prefix,work)&&strlen(store)==prefix+strlen(private_vault)
    &&!memcmp(base,store,prefix)&&EQ(store+prefix,private_vault),INVALID);
  struct stat st;
  require(!fstat(root,&st)&&st.st_uid==geteuid()&&!(st.st_mode&077)
    &&plain_metadata(root)&&plain_metadata(vault),UNSUPPORTED);
  require(!flock(root,LOCK_EX|LOCK_NB)&&!flock(vault,LOCK_EX|LOCK_NB),BUSY);
  for(int apply=0;apply<2;apply++){
    unsigned budget=MAX_NODES*2+16;
    clear_private(root,0,&budget,apply);
    clear_private(vault,0,&budget,apply);
  }
  unsigned empty=0;
  clear_private(root,0,&empty,0);
  clear_private(vault,0,&empty,0);
}
int main(void){
  char op[24],base[MAX_PATH_BYTES],store[MAX_PATH_BYTES],base_id[MAX_CHAIN],store_id[MAX_CHAIN];
  char root_id[MAX_CHAIN],vault_id[MAX_CHAIN],rel[513],slot[40],expected[MAX_CHAIN],parents[MAX_CHAIN],mode[8];
  text(op);text(base);text(store);text(base_id);text(store_id);text(rel);text(slot);text(expected);text(parents);text(mode);
  size_t n=field(body,sizeof body,0);
  if(!EQ(op,"lock"))require(getchar()==EOF&&!ferror(stdin),INVALID);
  require(strlen(slot)==36&&strspn(slot,"0123456789abcdef-")==36,INVALID);
  int root=pin(base,root_id),vault=pin(store,vault_id);
  struct stat r,v;
  require(!fstat(root,&r)&&!fstat(vault,&v)&&r.st_dev==v.st_dev&&!SAME(r,v)&&v.st_uid==geteuid()
    &&!(v.st_mode&077)&&local_volume(root)&&local_volume(vault),UNSUPPORTED);
  if(EQ(op,"probe")){
    probe(vault,slot);
    emit(root_id,vault_id,0,0);return 0;
  }
  require(EQ(root_id,base_id)&&EQ(vault_id,store_id),CONFLICT);
  char stage[64],saved[64],leaf[256],chain[MAX_CHAIN],id[MAX_CHAIN]="",now[MAX_CHAIN];
  snprintf(stage,sizeof stage,"%s.new",slot);snprintf(saved,sizeof saved,"%s.old",slot);
  if(EQ(op,"retire")){
    require(!n&&!*rel&&!*expected&&!*parents&&!*mode,INVALID);
    retire_private(base,store,slot,root,vault);
    emit(root_id,vault_id,0,0);return 0;
  }
  if(EQ(op,"lock")){
    require(!flock(root,LOCK_EX|LOCK_NB),BUSY);
    emit(root_id,vault_id,0,0);
    /* The descriptor dies with either endpoint, including an abrupt daemon exit. */
    require(getchar()==EOF,INVALID);
    return 0;
  }
  if(EQ(op,"list")||EQ(op,"inventory")){
    int folder=dup(root);
    if(*rel){
      int parent=parent_for(root,rel,leaf,chain,0);
      close(folder);folder=below(parent,leaf,DIRFLAGS,0);
      require(folder>=0,CONFLICT);exact_case(parent,leaf);close(parent);
    }
    struct stat begin,end;
    require(folder>=0&&!fstat(folder,&begin),IO);
    DIR *d=fdopendir(folder);require(d,IO);
    size_t len=0,count=0;
    struct dirent *entry;
    for(;;){
      errno=0;entry=readdir(d);
      if(!entry){require(!errno,IO);break;}
      const char *name=entry->d_name;
      if(EQ(name,".")||EQ(name,".."))continue;
      size_t size=strlen(name);
      require(++count<=MAX_NODES && count<=strtoul(mode,NULL,10)&&size<=255&&len+size+2<=MAX_BODY,LIMIT);
      struct stat st;
      require(!fstatat(folder,name,&st,AT_SYMLINK_NOFOLLOW)&&st.st_dev==begin.st_dev,CONFLICT);
      require(S_ISDIR(st.st_mode)||(S_ISREG(st.st_mode)&&st.st_nlink==1),CONFLICT);
      body[len++]=S_ISDIR(st.st_mode)?'d':'f';
      memcpy(body+len,name,size+1);len+=size+1;
      /* Private scan proof, including excluded names. An overwritten file or
       * chmod must invalidate the selection without opening a protected leaf. */
      if(EQ(op,"inventory")){
        int n=snprintf((char *)body+len,MAX_BODY+1-len,"%llx.%llx.%llx.%x.%llx.%llx.%llx.%llx",
          (unsigned long long)st.st_dev,(unsigned long long)st.st_ino,
          (unsigned long long)st.st_size,(unsigned)st.st_mode,
          (unsigned long long)MTIME(st).tv_sec,(unsigned long long)MTIME(st).tv_nsec,
          (unsigned long long)CTIME(st).tv_sec,(unsigned long long)CTIME(st).tv_nsec);
        require(n>0 && (size_t)n<MAX_BODY-len,LIMIT);
        len+=(size_t)n+1;
      }
    }
    require(!fstat(folder,&end)&&MTIME(begin).tv_sec==MTIME(end).tv_sec&&MTIME(begin).tv_nsec==MTIME(end).tv_nsec,CONFLICT);
    int again=pin(base,now);
    require(EQ(now,root_id),CONFLICT);
    if(*rel){
      int parent=parent_for(again,rel,leaf,chain,0);
      int check=below(parent,leaf,DIRFLAGS,0);
      require(check>=0&&!fstat(check,&end)&&SAME(begin,end),CONFLICT);
    }
    append_id(id,&begin);
    emit(id,"",0,len);closedir(d);return 0;
  }
  if(EQ(op,"pin")){emit(root_id,vault_id,0,0);return 0;}
  if(EQ(op,"stage")){
    require(*mode&&strspn(mode,"0123456789")==strlen(mode),INVALID);
    create_file(vault,stage,n,(unsigned)strtoul(mode,NULL,10));
  }
  if(EQ(op,"extend")){
    struct prefix_guard guard={.vault=vault,.parents=expected,.slot=slot};
    int selected=walk_parent(root,rel,leaf,chain,0,&guard);
    int again=pin(base,now);require(EQ(now,root_id),CONFLICT);
    char check[MAX_CHAIN];
    int reopened=parent_for(again,rel,leaf,check,0);
    require(EQ(check,chain),CONFLICT);
    close(selected);close(reopened);close(again);
    emit("",chain,0,0);return 0;
  }
  int dir=parent_for(root,rel,leaf,chain,EQ(op,"parents"));
  if(*parents)require(EQ(parents,chain),CONFLICT);
  if(EQ(op,"parents")){emit("",chain,0,0);return 0;}
  if(EQ(op,"absent")){
    struct stat st;
    require(fstatat(dir,leaf,&st,AT_SYMLINK_NOFOLLOW)<0&&errno==ENOENT,CONFLICT);
    emit("",chain,0,0);return 0;
  }
  if(EQ(op,"recovery")||EQ(op,"stage")||EQ(op,"staged")){
    close(dir);dir=dup(vault);strcpy(leaf,EQ(op,"recovery")?saved:stage);
  }
  struct stat file;
  if(EQ(op,"read")||EQ(op,"recovery")||EQ(op,"stage")||EQ(op,"staged")){
    int fd=open_regular(dir,leaf,&file,0);
    require(file.st_size>=0 && file.st_size<=MAX_BODY,LIMIT);
    if(EQ(op,"read"))require((uint64_t)file.st_size<=strtoul(mode,NULL,10),LIMIT);
    size_t len=0;
    while(len<(size_t)file.st_size){
      ssize_t got=read(fd,body+len,(size_t)file.st_size-len);
      require(got>0,CONFLICT);len+=(size_t)got;
    }
    stable(dir,leaf,fd,file);
    if(EQ(op,"read")){
      int again=pin(base,now);
      require(EQ(root_id,now),CONFLICT);
      char verify[MAX_CHAIN];int check=parent_for(again,rel,leaf,verify,0);
      require(EQ(chain,verify),CONFLICT);stable(check,leaf,fd,file);
    }
    append_id(id,&file);emit(id,chain,file.st_mode&0777,len);return 0;
  }
  if(EQ(op,"reserve")){
    int fd=open_regular(dir,leaf,&file,1);
    append_id(id,&file);require(*expected&&EQ(id,expected),CONFLICT);
    stable(dir,leaf,fd,file);
    sync_move(dir,leaf,vault,saved);
    struct stat displaced;
    if(fstatat(vault,saved,&displaced,AT_SYMLINK_NOFOLLOW)||!SAME(file,displaced)){
      /* A competing save won before reservation. Never occupy another editor's name. */
      if(!exclusive(vault,saved,dir,leaf)){fsync(vault);fsync(dir);}
      exit(CONFLICT);
    }
  }else if(EQ(op,"publish")||EQ(op,"restore")){
    const char *source=EQ(op,"publish")?stage:saved;
    int fd=open_regular(vault,source,&file,1);
    append_id(id,&file);if(*expected)require(EQ(id,expected),CONFLICT);
    stable(vault,source,fd,file);
    sync_move(vault,source,dir,leaf);
    struct stat visible;
    require(!fstatat(dir,leaf,&visible,AT_SYMLINK_NOFOLLOW)&&SAME(file,visible),CONFLICT);
  }else exit(INVALID);
  emit(id,chain,file.st_mode&0777,0);
  return 0;
}

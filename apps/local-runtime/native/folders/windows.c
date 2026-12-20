/* SPDX-License-Identifier: AGPL-3.0-only
 * ADR-0072 and ADR-0107. The Windows counterpart of main.c: the same framed
 * request on inherited pipes, the same operations, limits, exit codes and reply.
 * Every name below the selected root is opened relative to a held directory
 * handle (NtCreateFile with RootDirectory) without following any reparse point.
 * Ancestors stay open without FILE_SHARE_DELETE until exit, so nobody can rename
 * or replace them during a request. Renames are handle-relative and never
 * replace (FILE_RENAME_INFO with RootDirectory and ReplaceIfExists FALSE).
 * There is no pathname fallback. An absent primitive is a refusal. */
#ifndef _WIN32
#error "windows.c builds only for Windows"
#endif
#if !defined(_M_X64) && !defined(__x86_64__)
#error "The folder helper requires a native Windows x64 build"
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <sddl.h>
#include <fcntl.h>
#include <io.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

enum { INVALID=10, UNSUPPORTED=11, CONFLICT=12, ABSENT=13, LIMIT=14, BUSY=15, IO=16 };
enum { MAX_BODY=1048576, MAX_PATH_BYTES=4096, MAX_CHAIN=8192, MAX_NODES=2000, WIDE=4200 };
#define require(v,err) do{if(!(v))exit(err);}while(0)
#define EQ(a,b) (strcmp(a,b)==0)

#ifndef FILE_OPEN
#define FILE_OPEN 0x00000001
#endif
#ifndef FILE_CREATE
#define FILE_CREATE 0x00000002
#endif
#ifndef FILE_DIRECTORY_FILE
#define FILE_DIRECTORY_FILE 0x00000001
#endif
#ifndef FILE_NON_DIRECTORY_FILE
#define FILE_NON_DIRECTORY_FILE 0x00000040
#endif
#ifndef FILE_SYNCHRONOUS_IO_NONALERT
#define FILE_SYNCHRONOUS_IO_NONALERT 0x00000020
#endif
#ifndef FILE_OPEN_REPARSE_POINT
#define FILE_OPEN_REPARSE_POINT 0x00200000
#endif
/* Private names. Never depend on which status header the SDK includes. */
#define ST_NAME_NOT_FOUND ((NTSTATUS)0xC0000034L)
#define ST_PATH_NOT_FOUND ((NTSTATUS)0xC000003AL)
#define ST_NAME_COLLISION ((NTSTATUS)0xC0000035L)
#define ST_REFUSED ((NTSTATUS)0xC0000022L)
#define ST_SHARING_VIOLATION ((NTSTATUS)0xC0000043L)
#define ST_DELETE_PENDING ((NTSTATUS)0xC0000056L)
/* Data that can be recalled from elsewhere, a device or an offline copy is not a plain local file. */
#define UNSAFE_ATTRIBUTES (FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_OFFLINE|FILE_ATTRIBUTE_DEVICE| \
  0x00040000 /* RECALL_ON_OPEN */|0x00400000 /* RECALL_ON_DATA_ACCESS */)
#define DIR_ACCESS (FILE_LIST_DIRECTORY|FILE_TRAVERSE|FILE_READ_ATTRIBUTES|READ_CONTROL|SYNCHRONIZE)
/* Held ancestors refuse rename and deletion until this process exits. */
#define PINNED (FILE_SHARE_READ|FILE_SHARE_WRITE)
#define SHARED (FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE)

typedef struct {
  ULONGLONG volume;
  BYTE id[16];
  LONGLONG size, written, changed;
  DWORD attributes, links;
  int directory;
} Node;
#define SAME(a,b) ((a).volume==(b).volume && !memcmp((a).id,(b).id,16))

static NTSTATUS last;
static int missing(void){ return last==ST_NAME_NOT_FOUND || last==ST_PATH_NOT_FOUND; }
static unsigned char body[MAX_BODY+1];
static PSID user, default_owner;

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

/* CON, PRN, AUX, NUL, COM0-9, LPT0-9 (superscript digits too), CONIN$ and CONOUT$, with any extension. */
static int reserved(const char *s){
  char base[16];
  size_t n=strcspn(s,".");
  while(n && s[n-1]==' ')n--;
  if(n>=sizeof base)return 0;
  for(size_t i=0;i<n;i++)base[i]=(char)((s[i]>='a'&&s[i]<='z')?s[i]-32:s[i]);
  base[n]=0;
  if(EQ(base,"CON")||EQ(base,"PRN")||EQ(base,"AUX")||EQ(base,"NUL")||EQ(base,"CONIN$")||EQ(base,"CONOUT$"))
    return 1;
  if(n<4 || (memcmp(base,"COM",3) && memcmp(base,"LPT",3)))return 0;
  if(n==4 && base[3]>='0' && base[3]<='9')return 1;
  return n==5 && (unsigned char)base[3]==0xC2 &&
    ((unsigned char)base[4]==0xB9 || (unsigned char)base[4]==0xB2 || (unsigned char)base[4]==0xB3);
}
/* One portable component: no separators, streams, wildcards, controls,
 * trailing dot or space (Win32 would strip them) or device names. */
static int valid(const char *s){
  size_t n=strlen(s);
  if(!n || n>255 || EQ(s,".") || EQ(s,".."))return 0;
  for(const unsigned char *p=(const unsigned char*)s;*p;p++)
    if(*p<32 || strchr("/\\:*?\"<>|",*p))return 0;
  return s[n-1]!='.' && s[n-1]!=' ' && !reserved(s);
}
static int widen(const char *s,WCHAR *out,int cap){
  int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,s,-1,out,cap);
  return n>0 ? n-1 : -1;
}
static int inspect(HANDLE h,Node *s){
  FILE_ID_INFO id;
  FILE_BASIC_INFO basic;
  FILE_STANDARD_INFO standard;
  if(!GetFileInformationByHandleEx(h,FileIdInfo,&id,sizeof id) ||
     !GetFileInformationByHandleEx(h,FileBasicInfo,&basic,sizeof basic) ||
     !GetFileInformationByHandleEx(h,FileStandardInfo,&standard,sizeof standard))
    return 0;
  s->volume=id.VolumeSerialNumber;
  memcpy(s->id,id.FileId.Identifier,16);
  s->size=standard.EndOfFile.QuadPart;
  s->written=basic.LastWriteTime.QuadPart;
  s->changed=basic.ChangeTime.QuadPart;
  s->attributes=basic.FileAttributes;
  s->links=standard.NumberOfLinks;
  s->directory=!!(basic.FileAttributes&FILE_ATTRIBUTE_DIRECTORY);
  return 1;
}
static unsigned mode_of(const Node *s){
  /* Windows has one permission bit here. Report the canonical owner-only mode. */
  return (s->attributes&FILE_ATTRIBUTE_READONLY) ? 0400U : 0600U;
}
/* Relative to a held directory, never through a reparse point, never onto
 * another volume. Returns NULL and records the status on refusal. */
static HANDLE below(HANDLE dir,const char *name,ACCESS_MASK access,ULONG share,ULONG disposition,ULONG options){
  WCHAR wide[512];
  int n=widen(name,wide,512);
  require(n>0,INVALID);
  UNICODE_STRING u;
  u.Buffer=wide;
  u.Length=u.MaximumLength=(USHORT)((size_t)n*sizeof(WCHAR));
  OBJECT_ATTRIBUTES oa;
  InitializeObjectAttributes(&oa,&u,0,dir,NULL);
  IO_STATUS_BLOCK io;
  HANDLE h=NULL;
  last=NtCreateFile(&h,access|SYNCHRONIZE,&oa,&io,NULL,FILE_ATTRIBUTE_NORMAL,share,disposition,
                    options|FILE_SYNCHRONOUS_IO_NONALERT|FILE_OPEN_REPARSE_POINT,NULL,0);
  if(last<0)return NULL;
  Node a,b;
  if(!inspect(h,&a) || !inspect(dir,&b) || a.volume!=b.volume || (a.attributes&UNSAFE_ATTRIBUTES)){
    CloseHandle(h);
    last=ST_REFUSED;
    return NULL;
  }
  return h;
}
static int statat(HANDLE dir,const char *name,Node *out){
  HANDLE h=below(dir,name,FILE_READ_ATTRIBUTES,SHARED,FILE_OPEN,0);
  if(!h)return 0;
  int ok=inspect(h,out);
  CloseHandle(h);
  if(!ok)last=ST_REFUSED;
  return ok;
}
/* The stored long name, in its exact case. Refuses 8.3 aliases and case variants. */
static void exact_name(HANDLE h,const char *name){
  WCHAR want[512],got[WIDE];
  int n=widen(name,want,512);
  DWORD len=GetFinalPathNameByHandleW(h,got,WIDE,FILE_NAME_NORMALIZED|VOLUME_NAME_NONE);
  require(n>0 && len>(DWORD)n && len<WIDE,CONFLICT);
  require(got[len-(DWORD)n-1]==L'\\' && !wcsncmp(got+len-n,want,(size_t)n),CONFLICT);
}
static void append_id(char *chain,const Node *s){
  size_t n=strlen(chain);
  char id[33];
  for(int i=0;i<16;i++)snprintf(id+2*i,3,"%02x",s->id[15-i]);
  int len=snprintf(chain+n,MAX_CHAIN-n,"%s%llx.%s",n?"/":"",(unsigned long long)s->volume,id);
  require(len>0 && (size_t)len<MAX_CHAIN-n,LIMIT);
}
static int load_token(void){
  HANDLE token;
  DWORD length=0;
  if(!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token))return 0;
  GetTokenInformation(token,TokenUser,NULL,0,&length);
  TOKEN_USER *u=length>0 && length<=65536 ? malloc(length) : NULL;
  int ok=u && GetTokenInformation(token,TokenUser,u,length,&length);
  length=0;
  GetTokenInformation(token,TokenOwner,NULL,0,&length);
  TOKEN_OWNER *o=ok && length>0 && length<=65536 ? malloc(length) : NULL;
  ok=ok && o && GetTokenInformation(token,TokenOwner,o,length,&length);
  CloseHandle(token);
  if(!ok)return 0;
  user=u->User.Sid;
  default_owner=o->Owner;
  return 1;
}
static int is_sid(PSID sid,WELL_KNOWN_SID_TYPE type){
  BYTE buf[SECURITY_MAX_SID_SIZE];
  DWORD size=sizeof buf;
  return CreateWellKnownSid(type,NULL,buf,&size) && EqualSid(sid,buf);
}
/* The owner of a file this process may change. The equivalent of st_uid==geteuid(). */
static int owned(HANDLE h){
  PSID owner=NULL;
  PSECURITY_DESCRIPTOR sd=NULL;
  if(GetSecurityInfo(h,SE_FILE_OBJECT,OWNER_SECURITY_INFORMATION,&owner,NULL,NULL,NULL,&sd)!=ERROR_SUCCESS)
    return 0;
  int ok=owner && (EqualSid(owner,user) || EqualSid(owner,default_owner));
  LocalFree(sd);
  return ok;
}
/* The equivalent of an owner-only 0700 directory or 0600 file: owned by this
 * user and accessible only to this user, LocalSystem and the Administrators group. */
static int private_dir(HANDLE h){
  PSID owner=NULL;
  PACL acl=NULL;
  PSECURITY_DESCRIPTOR sd=NULL;
  if(GetSecurityInfo(h,SE_FILE_OBJECT,OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,
                     &owner,NULL,&acl,NULL,&sd)!=ERROR_SUCCESS)
    return 0;
  int ok=owner && acl && (EqualSid(owner,user) || EqualSid(owner,default_owner));
  for(DWORD i=0;ok && i<acl->AceCount;i++){
    ACE_HEADER *ace=NULL;
    ok=GetAce(acl,i,(void**)&ace);
    if(!ok || ace->AceType==ACCESS_DENIED_ACE_TYPE)continue;
    ok=ace->AceType==ACCESS_ALLOWED_ACE_TYPE;
    if(!ok)break;
    PSID sid=(PSID)&((ACCESS_ALLOWED_ACE*)ace)->SidStart;
    ok=EqualSid(sid,user) || is_sid(sid,WinLocalSystemSid) || is_sid(sid,WinBuiltinAdministratorsSid) ||
       (is_sid(sid,WinCreatorOwnerSid) && (ace->AceFlags&INHERIT_ONLY_ACE));
  }
  LocalFree(sd);
  return ok;
}
/* Only the unnamed data stream. The equivalent of refusing extended attributes. */
static int plain_metadata(HANDLE h){
  static BYTE buf[65536];
  if(!GetFileInformationByHandleEx(h,FileStreamInfo,buf,sizeof buf))return GetLastError()==ERROR_HANDLE_EOF;
  FILE_STREAM_INFO *s=(FILE_STREAM_INFO*)buf;
  return !s->NextEntryOffset && s->StreamNameLength==7*sizeof(WCHAR) &&
    !wcsncmp(s->StreamName,L"::$DATA",7);
}
/* Fixed, local NTFS volumes only, as the checkout helper. */
static int local_ntfs(WCHAR drive){
  WCHAR root[]={drive,L':',L'\\',0},fs[32];
  return GetDriveTypeW(root)==DRIVE_FIXED && GetVolumeInformationW(root,NULL,0,NULL,NULL,NULL,fs,32) &&
    !_wcsicmp(fs,L"NTFS");
}
/* Cross no reparse point, even in the trusted absolute prefix. The complete
 * identity chain (including every ancestor) is compared on each call. */
/* A drive-letter path on a fixed local NTFS volume with portable components. */
static void absolute(const char *path){
  char copy[MAX_PATH_BYTES];
  size_t len=strlen(path);
  require(len>3 && len<sizeof copy && ((path[0]>='A'&&path[0]<='Z')||(path[0]>='a'&&path[0]<='z')) &&
          path[1]==':' && path[2]=='\\',INVALID);
  strcpy(copy,path+3);
  for(char *part=copy,*sep;;part=sep+1){
    sep=strchr(part,'\\');
    if(sep)*sep=0;
    require(valid(part),INVALID);
    if(!sep)break;
  }
  require(local_ntfs((WCHAR)path[0]),UNSUPPORTED);
}
/* The normalized name of the handle is the requested path: no link, junction,
 * short name or other alias anywhere along it. */
static void same_path(HANDLE h,const char *path){
  WCHAR want[WIDE],got[WIDE];
  int n=widen(path,want,WIDE);
  DWORD got_len=GetFinalPathNameByHandleW(h,got,WIDE,FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);
  require(n>0 && got_len==(DWORD)n+4 && !wcsncmp(got,L"\\\\?\\",4) && !_wcsicmp(got+4,want),CONFLICT);
}
/* The daemon's private state (ADR-0107): the equivalent of POSIX owner-only
 * mode bits and uid, decided from the owner and DACL of the object itself. */
static void private_path(const char *path){
  absolute(path);
  WCHAR wide[WIDE],full[WIDE+4]={L'\\',L'\\',L'?',L'\\'};
  require(widen(path,wide,WIDE)>0,INVALID);
  wcscpy(full+4,wide);
  HANDLE h=CreateFileW(full,READ_CONTROL|FILE_READ_ATTRIBUTES,SHARED,NULL,OPEN_EXISTING,
                       FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  require(h!=INVALID_HANDLE_VALUE,GetLastError()==ERROR_FILE_NOT_FOUND||GetLastError()==ERROR_PATH_NOT_FOUND?ABSENT:IO);
  Node st;
  require(inspect(h,&st)&&!(st.attributes&UNSAFE_ATTRIBUTES)&&(st.directory||st.links==1),CONFLICT);
  same_path(h,path);
  require(private_dir(h),UNSUPPORTED);
}
static HANDLE pin(const char *path,char *chain){
  char copy[MAX_PATH_BYTES];
  absolute(path);
  WCHAR drive=(WCHAR)path[0],root[]={L'\\',L'\\',L'?',L'\\',drive,L':',L'\\',0};
  HANDLE dir=CreateFileW(root,DIR_ACCESS,PINNED,NULL,OPEN_EXISTING,
                         FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  require(dir!=INVALID_HANDLE_VALUE,IO);
  strcpy(copy,path+3);
  chain[0]=0;
  char *rest=copy;
  for(;;){
    char *sep=strchr(rest,'\\');
    if(sep)*sep=0;
    require(valid(rest),INVALID);
    HANDLE next=below(dir,rest,DIR_ACCESS,PINNED,FILE_OPEN,FILE_DIRECTORY_FILE);
    require(next,CONFLICT);
    Node st;
    require(inspect(next,&st) && st.directory,CONFLICT);
    append_id(chain,&st);
    dir=next; /* The ancestor stays open and pinned until exit. */
    if(!sep)break;
    rest=sep+1;
  }
  same_path(dir,path);
  return dir;
}
static int rename_at(HANDLE src,const char *from,HANDLE dst,const char *to){
  HANDLE h=below(src,from,DELETE|FILE_READ_ATTRIBUTES,SHARED,FILE_OPEN,0);
  if(!h)return missing() ? ERROR_FILE_NOT_FOUND : ERROR_ACCESS_DENIED;
  WCHAR wide[512];
  int n=widen(to,wide,512);
  require(n>0,INVALID);
  BYTE buf[sizeof(FILE_RENAME_INFO)+512*sizeof(WCHAR)];
  memset(buf,0,sizeof buf);
  FILE_RENAME_INFO *info=(FILE_RENAME_INFO*)buf;
  /* Zeroed: ReplaceIfExists is FALSE. */
  info->RootDirectory=dst;
  info->FileNameLength=(DWORD)((size_t)n*sizeof(WCHAR));
  memcpy(info->FileName,wide,(size_t)n*sizeof(WCHAR));
  int ok=SetFileInformationByHandle(h,FileRenameInfo,info,(DWORD)sizeof buf);
  DWORD err=ok ? 0 : GetLastError();
  CloseHandle(h);
  return (int)err;
}
/* NTFS logs the rename. The daemon's journal reconciles either outcome after a crash. */
static void sync_move(HANDLE src,const char *from,HANDLE dst,const char *to){
  int err=rename_at(src,from,dst,to);
  require(!err,err==ERROR_ALREADY_EXISTS||err==ERROR_FILE_EXISTS||err==ERROR_FILE_NOT_FOUND||
          err==ERROR_SHARING_VIOLATION||err==ERROR_ACCESS_DENIED ? CONFLICT : UNSUPPORTED);
}
struct prefix_guard { HANDLE vault; const char *parents,*slot; };
/* For a reviewed addition the existing prefix must be identical and all
 * following components must be new. Directories are created privately and
 * moved exclusively, so a replacement before the open is detected by identity. */
static HANDLE walk_parent(HANDLE root,const char *rel,char *leaf,char *chain,int create,const struct prefix_guard *guard){
  char copy[513],*rest=copy;
  require(strlen(rel)<sizeof copy,INVALID);
  strcpy(copy,rel);
  HANDLE dir=root;
  int depth=0,extending=0;
  chain[0]=0;
  for(;;){
    char *sep=strchr(rest,'/');
    if(sep)*sep=0;
    char *part=rest;
    require(valid(part)&&++depth<=32,INVALID);
    if(!sep){
      require(!guard||extending||EQ(chain,guard->parents),CONFLICT);
      strcpy(leaf,part);return dir;
    }
    rest=sep+1;
    HANDLE next=below(dir,part,DIR_ACCESS,PINNED,FILE_OPEN,FILE_DIRECTORY_FILE);
    Node private_dir_node={0};
    if(guard){
      if(extending||EQ(chain,guard->parents)){
        require(!next&&missing(),CONFLICT);
        extending=1;
        char stage[64];
        snprintf(stage,sizeof stage,"%s.dir",guard->slot);
        HANDLE held=below(guard->vault,stage,DIR_ACCESS,SHARED,FILE_CREATE,FILE_DIRECTORY_FILE);
        require(held&&inspect(held,&private_dir_node)&&private_dir(held),CONFLICT);
        sync_move(guard->vault,stage,dir,part);
        next=below(dir,part,DIR_ACCESS,PINNED,FILE_OPEN,FILE_DIRECTORY_FILE);
        CloseHandle(held);
      }else require(next,CONFLICT);
    }else if(!next && missing() && create){
      next=below(dir,part,DIR_ACCESS,PINNED,FILE_CREATE,FILE_DIRECTORY_FILE);
    }
    require(next,missing()?ABSENT:CONFLICT);
    exact_name(next,part);
    Node st;
    require(inspect(next,&st)&&st.directory,CONFLICT);
    if(extending)require(SAME(private_dir_node,st),CONFLICT);
    append_id(chain,&st);
    if(guard&&!extending){
      size_t size=strlen(chain);
      require(!strncmp(chain,guard->parents,size)&&(!guard->parents[size]||guard->parents[size]=='/'),CONFLICT);
    }
    dir=next;
  }
}
static HANDLE parent_for(HANDLE root,const char *rel,char *leaf,char *chain,int create){
  return walk_parent(root,rel,leaf,chain,create,NULL);
}
static HANDLE open_regular(HANDLE dir,const char *name,Node *out,int mutation){
  Node st;
  if(!statat(dir,name,&st))exit(missing()?ABSENT:CONFLICT);
  require(!st.directory&&st.links==1,CONFLICT);
  /* A mutation also excludes concurrent writers while this handle is open. */
  HANDLE fd=below(dir,name,FILE_READ_DATA|FILE_READ_ATTRIBUTES|READ_CONTROL,
                  mutation?FILE_SHARE_READ|FILE_SHARE_DELETE:SHARED,FILE_OPEN,FILE_NON_DIRECTORY_FILE);
  require(fd&&inspect(fd,out)&&SAME(st,*out)&&out->links==1,CONFLICT);
  exact_name(fd,name);
  if(mutation)require(owned(fd)&&plain_metadata(fd),UNSUPPORTED);
  return fd;
}
static void stable(HANDLE dir,const char *name,HANDLE fd,Node st){
  Node a,b;
  require(inspect(fd,&a)&&statat(dir,name,&b)&&SAME(a,b)&&SAME(st,a)&&a.links==1&&st.size==a.size
    &&a.attributes==st.attributes&&a.written==st.written&&a.changed==st.changed,CONFLICT);
}
static void emit(const char *id,const char *parent,unsigned mode,size_t n){
  require(printf("OCW1 %s %s %u %llu\n",*id?id:"-",*parent?parent:"-",mode,(unsigned long long)n)>0,IO);
  require(fwrite(body,1,n,stdout)==n && !fflush(stdout),IO);
}
static void create_file(HANDLE dir,const char *name,size_t n,unsigned mode){
  require((mode&~0777U)==0&&(mode&0400),UNSUPPORTED);
  /* Only the canonical modes that Windows can represent. */
  require(mode==0600U||mode==0400U,UNSUPPORTED);
  HANDLE fd=below(dir,name,FILE_WRITE_DATA|FILE_WRITE_ATTRIBUTES|FILE_READ_ATTRIBUTES|READ_CONTROL,
                  FILE_SHARE_READ,FILE_CREATE,FILE_NON_DIRECTORY_FILE);
  require(fd,last==ST_NAME_COLLISION?CONFLICT:IO);
  size_t off=0;
  while(off<n){
    DWORD chunk=(DWORD)(n-off>65536?65536:n-off),wrote=0;
    require(WriteFile(fd,body+off,chunk,&wrote,NULL)&&wrote>0,IO);
    off+=wrote;
  }
  require(plain_metadata(fd),UNSUPPORTED);
  if(mode==0400U){
    FILE_BASIC_INFO basic;
    require(GetFileInformationByHandleEx(fd,FileBasicInfo,&basic,sizeof basic),IO);
    basic.FileAttributes|=FILE_ATTRIBUTE_READONLY;
    require(SetFileInformationByHandle(fd,FileBasicInfo,&basic,sizeof basic),IO);
  }
  require(FlushFileBuffers(fd)&&CloseHandle(fd),IO);
}
static void remove_entry(HANDLE dir,const char *name){
  HANDLE h=below(dir,name,DELETE|FILE_READ_ATTRIBUTES,SHARED,FILE_OPEN,FILE_NON_DIRECTORY_FILE);
  require(h,IO);
  FILE_DISPOSITION_INFO gone={TRUE};
  require(SetFileInformationByHandle(h,FileDispositionInfo,&gone,sizeof gone)&&CloseHandle(h),IO);
}
static void probe(HANDLE vault,const char *slot){
  char a[64],b[64],c[64];
  snprintf(a,sizeof a,".ocw-probe-a-%s",slot);
  snprintf(b,sizeof b,".ocw-probe-b-%s",slot);
  snprintf(c,sizeof c,".ocw-probe-c-%s",slot);
  create_file(vault,a,0,0600);
  create_file(vault,b,0,0600);
  int err=rename_at(vault,a,vault,b);
  require(err==ERROR_ALREADY_EXISTS||err==ERROR_FILE_EXISTS,UNSUPPORTED);
  /* The volume under test is the same one as the selected root. Never
   * publish or remove a probe name in a user-visible tree. */
  sync_move(vault,a,vault,c);
  sync_move(vault,c,vault,a);
  remove_entry(vault,a);
  remove_entry(vault,b);
}
/* One exclusive holder per selected root, released by the kernel when this
 * process ends, including an abrupt daemon exit. The lock is a file inside
 * the vault, whose owner and DACL were just verified private to this user, so
 * no other account can create, squat or hold the name (no shared kernel
 * object namespace is involved). The handle shares nothing and deletes the
 * file on close; a stale file left by a power loss is simply reopened. */
static void lock_root(HANDLE vault,const char *root_id){
  const char *leaf=strrchr(root_id,'/');
  leaf=leaf?leaf+1:root_id;
  char name[MAX_CHAIN+16];
  require(snprintf(name,sizeof name,".ocw-lock-%s",leaf)<(int)sizeof name,LIMIT);
  HANDLE gate=below(vault,name,DELETE|FILE_READ_ATTRIBUTES|READ_CONTROL,0,FILE_OPEN_IF,
                    FILE_NON_DIRECTORY_FILE|FILE_DELETE_ON_CLOSE);
  require(gate,last==ST_SHARING_VIOLATION||last==ST_DELETE_PENDING?BUSY:IO);
  Node st;
  require(inspect(gate,&st)&&!st.directory&&st.links==1&&owned(gate),CONFLICT);
}
int main(void){
  _setmode(_fileno(stdin),_O_BINARY);
  _setmode(_fileno(stdout),_O_BINARY);
  static char op[24],base[MAX_PATH_BYTES],store[MAX_PATH_BYTES],base_id[MAX_CHAIN],store_id[MAX_CHAIN];
  static char root_id[MAX_CHAIN],vault_id[MAX_CHAIN],rel[513],slot[40],expected[MAX_CHAIN],parents[MAX_CHAIN],mode[8];
  text(op);text(base);text(store);text(base_id);text(store_id);text(rel);text(slot);text(expected);text(parents);text(mode);
  size_t n=field(body,sizeof body,0);
  if(!EQ(op,"lock"))require(getchar()==EOF&&!ferror(stdin),INVALID);
  require(strlen(slot)==36&&strspn(slot,"0123456789abcdef-")==36,INVALID);
  require(load_token(),IO);
  /* Service copies are retired only on a Linux service. */
  if(EQ(op,"retire"))exit(UNSUPPORTED);
  if(EQ(op,"private")){
    require(!n&&!*store&&!*base_id&&!*store_id&&!*rel&&!*expected&&!*parents&&!*mode,INVALID);
    private_path(base);
    emit("","",0,0);return 0;
  }
  HANDLE root=pin(base,root_id),vault=pin(store,vault_id);
  Node r,v;
  require(inspect(root,&r)&&inspect(vault,&v)&&r.volume==v.volume&&!SAME(r,v)&&private_dir(vault),UNSUPPORTED);
  if(EQ(op,"probe")){
    probe(vault,slot);
    emit(root_id,vault_id,0,0);return 0;
  }
  require(EQ(root_id,base_id)&&EQ(vault_id,store_id),CONFLICT);
  static char stage[64],saved[64],leaf[256],chain[MAX_CHAIN],id[MAX_CHAIN],now[MAX_CHAIN];
  snprintf(stage,sizeof stage,"%s.new",slot);snprintf(saved,sizeof saved,"%s.old",slot);
  if(EQ(op,"lock")){
    lock_root(vault,root_id);
    emit(root_id,vault_id,0,0);
    /* The lock dies with either endpoint, including an abrupt daemon exit. */
    require(getchar()==EOF,INVALID);
    return 0;
  }
  if(EQ(op,"list")||EQ(op,"inventory")){
    HANDLE folder=root;
    if(*rel){
      HANDLE parent=parent_for(root,rel,leaf,chain,0);
      folder=below(parent,leaf,DIR_ACCESS,PINNED,FILE_OPEN,FILE_DIRECTORY_FILE);
      require(folder,CONFLICT);exact_name(folder,leaf);
    }
    Node begin,end;
    require(inspect(folder,&begin)&&begin.directory,IO);
    static ULONGLONG listing[8192]; /* Aligned for FILE_ID_BOTH_DIR_INFO. */
    size_t len=0,count=0;
    unsigned long limit=strtoul(mode,NULL,10);
    FILE_INFO_BY_HANDLE_CLASS cls=FileIdBothDirectoryRestartInfo;
    for(;;){
      if(!GetFileInformationByHandleEx(folder,cls,listing,sizeof listing)){
        require(GetLastError()==ERROR_NO_MORE_FILES,IO);
        break;
      }
      cls=FileIdBothDirectoryInfo;
      for(FILE_ID_BOTH_DIR_INFO *e=(FILE_ID_BOTH_DIR_INFO*)listing;;
          e=(FILE_ID_BOTH_DIR_INFO*)((BYTE*)e+e->NextEntryOffset)){
        int wide_len=(int)(e->FileNameLength/sizeof(WCHAR));
        int dot=(wide_len==1&&e->FileName[0]==L'.')||(wide_len==2&&e->FileName[0]==L'.'&&e->FileName[1]==L'.');
        if(!dot){
          char name[1024];
          int size=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,e->FileName,wide_len,name,1023,NULL,NULL);
          require(size>0,CONFLICT);
          require(size<=255,LIMIT);
          name[size]=0;
          require(++count<=MAX_NODES&&count<=limit&&len+(size_t)size+2<=MAX_BODY,LIMIT);
          Node st;
          require(statat(folder,name,&st)&&st.volume==begin.volume,CONFLICT);
          require(st.directory||st.links==1,CONFLICT);
          body[len++]=st.directory?'d':'f';
          memcpy(body+len,name,(size_t)size+1);len+=(size_t)size+1;
          /* Private scan proof, including excluded names. An overwritten file or
           * attribute change must invalidate the selection without opening a protected leaf. */
          if(EQ(op,"inventory")){
            char fid[33];
            for(int i=0;i<16;i++)snprintf(fid+2*i,3,"%02x",st.id[15-i]);
            int w=snprintf((char *)body+len,MAX_BODY+1-len,"%llx.%s.%llx.%x.%llx.%lx.%llx.%lx",
              (unsigned long long)st.volume,fid,(unsigned long long)st.size,mode_of(&st),
              (unsigned long long)st.written,(unsigned long)st.attributes,
              (unsigned long long)st.changed,(unsigned long)st.links);
            require(w>0 && (size_t)w<MAX_BODY-len,LIMIT);
            len+=(size_t)w+1;
          }
        }
        if(!e->NextEntryOffset)break;
      }
    }
    require(inspect(folder,&end)&&begin.written==end.written&&begin.changed==end.changed,CONFLICT);
    HANDLE again=pin(base,now);
    require(EQ(now,root_id),CONFLICT);
    if(*rel){
      HANDLE parent=parent_for(again,rel,leaf,chain,0);
      HANDLE check=below(parent,leaf,DIR_ACCESS,PINNED,FILE_OPEN,FILE_DIRECTORY_FILE);
      require(check&&inspect(check,&end)&&SAME(begin,end),CONFLICT);
    }
    id[0]=0;append_id(id,&begin);
    emit(id,"",0,len);return 0;
  }
  if(EQ(op,"pin")){emit(root_id,vault_id,0,0);return 0;}
  if(EQ(op,"stage")){
    require(*mode&&strspn(mode,"0123456789")==strlen(mode),INVALID);
    create_file(vault,stage,n,(unsigned)strtoul(mode,NULL,10));
  }
  if(EQ(op,"extend")){
    struct prefix_guard guard={vault,expected,slot};
    walk_parent(root,rel,leaf,chain,0,&guard);
    HANDLE again=pin(base,now);require(EQ(now,root_id),CONFLICT);
    static char check[MAX_CHAIN];
    parent_for(again,rel,leaf,check,0);
    require(EQ(check,chain),CONFLICT);
    emit("",chain,0,0);return 0;
  }
  HANDLE dir=parent_for(root,rel,leaf,chain,EQ(op,"parents"));
  if(*parents)require(EQ(parents,chain),CONFLICT);
  if(EQ(op,"parents")){emit("",chain,0,0);return 0;}
  if(EQ(op,"absent")){
    Node st;
    require(!statat(dir,leaf,&st)&&missing(),CONFLICT);
    emit("",chain,0,0);return 0;
  }
  if(EQ(op,"recovery")||EQ(op,"stage")||EQ(op,"staged")){
    dir=vault;strcpy(leaf,EQ(op,"recovery")?saved:stage);
  }
  Node file;
  id[0]=0;
  if(EQ(op,"read")||EQ(op,"recovery")||EQ(op,"stage")||EQ(op,"staged")){
    HANDLE fd=open_regular(dir,leaf,&file,0);
    require(file.size>=0 && file.size<=MAX_BODY,LIMIT);
    if(EQ(op,"read"))require((unsigned long long)file.size<=strtoull(mode,NULL,10),LIMIT);
    size_t len=0;
    while(len<(size_t)file.size){
      DWORD got=0;
      require(ReadFile(fd,body+len,(DWORD)((size_t)file.size-len),&got,NULL)&&got>0,CONFLICT);
      len+=got;
    }
    stable(dir,leaf,fd,file);
    if(EQ(op,"read")){
      HANDLE again=pin(base,now);
      require(EQ(root_id,now),CONFLICT);
      static char verify[MAX_CHAIN];
      HANDLE check=parent_for(again,rel,leaf,verify,0);
      require(EQ(chain,verify),CONFLICT);stable(check,leaf,fd,file);
    }
    append_id(id,&file);emit(id,chain,mode_of(&file),len);return 0;
  }
  if(EQ(op,"reserve")){
    HANDLE fd=open_regular(dir,leaf,&file,1);
    append_id(id,&file);require(*expected&&EQ(id,expected),CONFLICT);
    stable(dir,leaf,fd,file);
    sync_move(dir,leaf,vault,saved);
    Node displaced;
    if(!statat(vault,saved,&displaced)||!SAME(file,displaced)){
      /* A competing save won before reservation. Never occupy another editor's name. */
      rename_at(vault,saved,dir,leaf);
      exit(CONFLICT);
    }
  }else if(EQ(op,"publish")||EQ(op,"restore")){
    const char *source=EQ(op,"publish")?stage:saved;
    HANDLE fd=open_regular(vault,source,&file,1);
    append_id(id,&file);if(*expected)require(EQ(id,expected),CONFLICT);
    stable(vault,source,fd,file);
    sync_move(vault,source,dir,leaf);
    Node visible;
    require(statat(dir,leaf,&visible)&&SAME(file,visible),CONFLICT);
  }else exit(INVALID);
  emit(id,chain,mode_of(&file),0);
  return 0;
}

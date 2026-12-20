/* SPDX-License-Identifier: AGPL-3.0-only
 * The Windows entry delegates the lease verb to the reviewed v1 implementation.
 * Framing, argument quoting and accounting checks are portable. */
#ifdef _WIN32
#if !defined(_M_X64) || defined(_M_ARM64EC)
#error "Checkout writer requires a native Windows x64 build"
#endif
#define main checkout_lease_main
#include "main.c"
#undef main
#else
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#define REQUIRE(c) do { if (!(c)) return 0; } while (0)
#endif

enum { CONTROL=3, MAX_FIELDS=8192, MAX_PAYLOAD=1024*1024 };
typedef struct {
  char data[MAX_PAYLOAD];
  char *argv[MAX_FIELDS], *env[MAX_FIELDS];
  size_t argc, envc;
} Launch;

static int executable(const char *path) {
  size_t len=strlen(path);
  REQUIRE(len>=8 && ((path[0]>='A' && path[0]<='Z') || (path[0]>='a' && path[0]<='z')) &&
          path[1]==':' && path[2]=='\\' && !strpbrk(path+3,":/\"*?<>|"));
  const char *part=path+3;
  for(const char *p=part;*p;p++){
    REQUIRE((unsigned char)*p>=32);
    if(*p=='\\'){
      REQUIRE(p!=part && p[-1]!='.' && p[-1]!=' ');
      part=p+1;
    }
  }
  const char *ext=path+len-4;
  return ext>part && ext[0]=='.' && (ext[1]=='e'||ext[1]=='E') &&
    (ext[2]=='x'||ext[2]=='X') && (ext[3]=='e'||ext[3]=='E');
}

static int read_launch(FILE *input, Launch *out) {
  unsigned char size[4];
  REQUIRE(fread(size,1,sizeof size,input)==sizeof size);
  uint32_t n=(uint32_t)size[0] | ((uint32_t)size[1]<<8) |
             ((uint32_t)size[2]<<16) | ((uint32_t)size[3]<<24);
  REQUIRE(n && n<=MAX_PAYLOAD && fread(out->data,1,n,input)==n);
  out->argc=out->envc=0;
  int in_env=0;
  for(char *p=out->data,*end=p+n;p<end;){
    char *nul=memchr(p,0,(size_t)(end-p));
    REQUIRE(nul && nul>p);
    if(in_env){
      char *equals=strchr(p+1,'=');
      REQUIRE(*p=='V' && equals && equals>p+1 && out->envc<MAX_FIELDS);
      out->env[out->envc++]=p+1;
    }else if(*p=='E' && nul==p+1){
      REQUIRE(out->argc && executable(out->argv[0]));
      in_env=1;
    }else{
      REQUIRE(*p=='A' && out->argc<MAX_FIELDS);
      out->argv[out->argc++]=p+1;
    }
    p=nul+1;
  }
  return in_env;
}

/* Always quote, including empty arguments. Double backslashes only in front
 * of a quote (including the closing delimiter) and escape literal quotes. */
static int append_argument(wchar_t *line,size_t cap,size_t *used,const wchar_t *arg) {
  size_t at=*used;
  REQUIRE(at+3+(at!=0)<=cap);
  if(at)line[at++]=L' ';
  line[at++]=L'"';
  for(;;){
    size_t slashes=0;
    while(*arg==L'\\'){slashes++;arg++;}
    if(!*arg || *arg==L'"')slashes*=2;
    if(*arg==L'"')slashes++;
    REQUIRE(at+slashes+2+(*arg!=0)<=cap);
    while(slashes){line[at++]=L'\\';slashes--;}
    if(!*arg)break;
    line[at++]=*arg++;
  }
  line[at++]=L'"';
  line[at]=0;
  *used=at;
  return 1;
}

/* Job accounting is cumulative on one handle. Reused process IDs, detached
 * streams and leader exit cannot replace a consistent whole-job sample. */
typedef struct { uint32_t total,exited; int drained; } Census;
enum Observation { UNCERTAIN, OCCUPIED, DRAINED };
static inline enum Observation observe(Census *last,uint32_t total,uint32_t active,int leader_done) {
  if(!total || active>total || total<last->total || total-active<last->exited)return UNCERTAIN;
  last->total=total;
  last->exited=total-active;
  last->drained=leader_done && !active;
  return last->drained ? DRAINED : OCCUPIED;
}
static inline int confirmed(const Census *last,uint32_t total,uint32_t active) {
  return last->drained && last->total==total && !active;
}

#ifdef _WIN32
static Launch launch;
static Census census;
static WCHAR application[PATH_CAP],command[PATH_CAP],working[PATH_CAP];
static WCHAR environment[MAX_PAYLOAD+2],values[MAX_PAYLOAD+1],*entries[MAX_FIELDS];
static char sponsor[33];
static Claim parent_claim;
static Identity parent_id,record_id;
static HANDLE control,job,ancestors[DEPTH];

static int compare_keys(const void *a,const void *b) {
  const WCHAR *left=*(WCHAR *const *)a,*right=*(WCHAR *const *)b;
  int result=CompareStringOrdinal(left,(int)(wcschr(left,L'=')-left),
                                  right,(int)(wcschr(right,L'=')-right),TRUE);
  return result ? result-CSTR_EQUAL : 0;
}

static int prepare_launch(void) {
  WCHAR arg[PATH_CAP];
  size_t used=0;
  REQUIRE(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,cwd,-1,working,PATH_CAP));
  for(size_t i=0;i<launch.argc;i++){
    WCHAR *value=i ? arg : application;
    REQUIRE(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,launch.argv[i],-1,value,PATH_CAP));
    REQUIRE(append_argument(command,PATH_CAP-1,&used,value));
  }
  used=0;
  for(size_t i=0;i<launch.envc;i++){
    entries[i]=values+used;
    int len=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,launch.env[i],-1,entries[i],
                                (int)(MAX_PAYLOAD-used));
    REQUIRE(len>0);
    used+=(size_t)len;
  }
  qsort(entries,launch.envc,sizeof *entries,compare_keys);
  used=0;
  for(size_t i=0;i<launch.envc;i++){
    REQUIRE(!i || compare_keys(&entries[i-1],&entries[i])<0);
    size_t len=wcslen(entries[i])+1;
    REQUIRE(used+len<=MAX_PAYLOAD);
    memcpy(environment+used,entries[i],len*sizeof(WCHAR));
    used+=len;
  }
  environment[used]=environment[used+1]=0;
  return 1;
}

/* Like the original lease, hold each namespace component without share-delete.
 * A writer must find the existing protected directory. It never creates one. */
static int existing_namespace(void) {
  REQUIRE(private_scope() && local_ntfs(space));
  for(WCHAR *end=space+3;*end;end++){
    if(*end!=L'\\')continue;
    *end=0;
    HANDLE h=open_directory(space);
    REQUIRE(inspect_handle(h,space,1,NULL));
    *end=L'\\';
  }
  space_handle=open_directory(space);
  return inspect_handle(space_handle,space,1,&mine.space) && ownership(space_handle,SE_FILE_OBJECT);
}

/* A second handle cannot obtain even a shared lock while the v1 lease holds
 * its exclusive byte just beyond the record. All other errors are denials. */
static int sponsor_locked(HANDLE h) {
  OVERLAPPED range={0};
  range.Offset=sizeof mine;
  if(LockFileEx(h,LOCKFILE_FAIL_IMMEDIATELY,0,1,0,&range)){
    UnlockFileEx(h,0,1,0,&range);
    return 0;
  }
  return GetLastError()==ERROR_LOCK_VIOLATION;
}

enum Check { PUBLISH_WRITER, RESUME_WRITER, RETIRE_WRITER };
static int inspect_claim(const WCHAR *base,enum Check phase,int *joined,int *self) {
  WCHAR path[PATH_CAP],wanted[48];
  REQUIRE(!wcsncmp(base,L"lease-",6) && wcslen(base)==38);
  REQUIRE(swprintf(path,PATH_CAP,L"%ls\\%ls",space,base)>0);
  HANDLE h=CreateFileW(path,GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                        NULL,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  Claim other;
  Identity id;
  REQUIRE(read_record(h,path,&other) && inspect_handle(h,path,0,&id));
  REQUIRE(swprintf(wanted,48,L"lease-%hs",other.nonce)>0 && !wcscmp(base,wanted));
  if(!strcmp(other.nonce,sponsor)){
    /* Windows leases have managed=0. A live writer can never sponsor another
     * writer, even after the daemon has retired its own record. */
    REQUIRE(!*joined && !other.managed && other.git==mine.git && other.depth==mine.depth &&
            other.root==mine.root && !memcmp(other.chain,mine.chain,sizeof mine.chain) &&
            sponsor_locked(h));
    if(phase==PUBLISH_WRITER){
      parent_id=id;
      parent_claim=other;
    }else REQUIRE(same(parent_id,id) && !memcmp(&parent_claim,&other,sizeof other));
    *joined=1;
  }else if(!strcmp(other.nonce,mine.nonce)){
    REQUIRE(!*self && phase!=PUBLISH_WRITER && same(id,record_id) && !memcmp(&other,&mine,sizeof mine));
    *self=1;
  }else REQUIRE(!overlaps(&mine,&other));
  return CloseHandle(h);
}

/* The namespace mutex is held throughout each scan. A normal owner release
 * may have removed the sponsor by retirement, never before resume. */
static int consistent(enum Check phase) {
  Identity id;
  REQUIRE(inspect_handle(space_handle,space,1,&id) && same(id,mine.space) &&
          ownership(space_handle,SE_FILE_OBJECT));
  WCHAR path[PATH_CAP];
  WIN32_FIND_DATAW entry;
  REQUIRE(swprintf(path,PATH_CAP,L"%ls\\*",space)>0);
  HANDLE it=FindFirstFileW(path,&entry);
  REQUIRE(it!=INVALID_HANDLE_VALUE);
  unsigned count=0;
  int joined=0,self=0;
  do{
    if(!wcscmp(entry.cFileName,L".") || !wcscmp(entry.cFileName,L".."))continue;
    REQUIRE(++count<=MAX_LEASES && inspect_claim(entry.cFileName,phase,&joined,&self));
  }while(FindNextFileW(it,&entry));
  REQUIRE(GetLastError()==ERROR_NO_MORE_FILES && FindClose(it));
  REQUIRE(joined || phase==RETIRE_WRITER);
  if(phase==PUBLISH_WRITER)REQUIRE(count<MAX_LEASES);
  else REQUIRE(self && intact() && inspect_handle(lease_handle,lease,0,&id) && same(id,record_id));
  REQUIRE(recheck());
  /* Hold the entire ancestry across launch. Retain the original root and
   * leaf handles from pin(), including when both refer to one directory. */
  REQUIRE(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,cwd,-1,path,PATH_CAP));
  WCHAR *end=path+3;
  for(uint32_t i=0;i<mine.depth;i++){
    while(*end && *end!=L'\\')end++;
    int leaf=i+1==mine.depth;
    REQUIRE(leaf==!*end);
    *end=0;
    if(phase==PUBLISH_WRITER)
      ancestors[i]=leaf ? leaf_handle : (i==mine.root ? root_handle : open_directory(path));
    REQUIRE(inspect_handle(ancestors[i],path,1,&id) && same(id,mine.chain[i]));
    if(!leaf)*end++=L'\\';
  }
  return 1;
}

static int publish_writer(void) {
  mine.managed=1;
  REQUIRE(strcmp(sponsor,mine.nonce) && pin(&mine,1) && valid(&mine) && existing_namespace());
  REQUIRE(consistent(PUBLISH_WRITER) && swprintf(lease,PATH_CAP,L"%ls\\%hs",space,name)>0);
  lease_handle=CreateFileW(lease,GENERIC_READ|GENERIC_WRITE|DELETE,FILE_SHARE_READ,
                            &security,CREATE_NEW,FILE_FLAG_OPEN_REPARSE_POINT,NULL);
  REQUIRE(inspect_handle(lease_handle,lease,0,&record_id));
  OVERLAPPED range={0};
  range.Offset=sizeof mine;
  DWORD written;
  REQUIRE(LockFileEx(lease_handle,LOCKFILE_EXCLUSIVE_LOCK|LOCKFILE_FAIL_IMMEDIATELY,0,1,0,&range));
  REQUIRE(WriteFile(lease_handle,&mine,sizeof mine,&written,NULL) && written==sizeof mine &&
          FlushFileBuffers(lease_handle) && intact());
  return ReleaseMutex(gate);
}

static int enter_namespace(void) {
  DWORD lock=WaitForSingleObject(gate,5000);
  return lock==WAIT_OBJECT_0 || lock==WAIT_ABANDONED;
}

static int private_job(void) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  DWORD flags;
  REQUIRE(GetHandleInformation(job,&flags) && !(flags&HANDLE_FLAG_INHERIT));
  REQUIRE(QueryInformationJobObject(job,JobObjectExtendedLimitInformation,&limits,sizeof limits,NULL));
  flags=limits.BasicLimitInformation.LimitFlags;
  return (flags&JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) &&
         !(flags&(JOB_OBJECT_LIMIT_BREAKAWAY_OK|JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK));
}

static int prepare_job(void) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits={0};
  limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  job=CreateJobObjectW(&security,NULL);
  return job && ownership(job,SE_KERNEL_OBJECT) &&
    SetInformationJobObject(job,JobObjectExtendedLimitInformation,&limits,sizeof limits) && private_job();
}

static int account(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION *info) {
  return QueryInformationJobObject(job,JobObjectBasicAccountingInformation,info,sizeof *info,NULL);
}

static int quiet_control(void) {
  DWORD pending;
  return PeekNamedPipe(control,NULL,0,NULL,&pending,NULL) && !pending;
}

static int suspended(PROCESS_INFORMATION *child,HANDLE streams[3]) {
  STARTUPINFOEXW startup={0};
  startup.StartupInfo.cb=sizeof startup;
  startup.StartupInfo.dwFlags=STARTF_USESTDHANDLES;
  for(int i=0;i<3;i++){
    HANDLE h=(HANDLE)_get_osfhandle(i);
    REQUIRE(h!=control && GetFileType(h)==FILE_TYPE_PIPE);
    REQUIRE(DuplicateHandle(GetCurrentProcess(),h,GetCurrentProcess(),&streams[i],
                            0,TRUE,DUPLICATE_SAME_ACCESS));
  }
  startup.StartupInfo.hStdInput=streams[0];
  startup.StartupInfo.hStdOutput=streams[1];
  startup.StartupInfo.hStdError=streams[2];
  SIZE_T bytes=0;
  REQUIRE(!InitializeProcThreadAttributeList(NULL,2,0,&bytes) &&
          GetLastError()==ERROR_INSUFFICIENT_BUFFER && bytes);
  startup.lpAttributeList=malloc(bytes);
  REQUIRE(startup.lpAttributeList && InitializeProcThreadAttributeList(startup.lpAttributeList,2,0,&bytes));
  /* Both attributes are mandatory. A nested job unsupported by this host
   * must fail at creation, never fall back to a post-spawn assignment. */
  int created=UpdateProcThreadAttribute(startup.lpAttributeList,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                        streams,3*sizeof(HANDLE),NULL,NULL) &&
    UpdateProcThreadAttribute(startup.lpAttributeList,0,PROC_THREAD_ATTRIBUTE_JOB_LIST,
                              &job,sizeof job,NULL,NULL) && quiet_control() &&
    CreateProcessW(application,command,NULL,NULL,TRUE,
                   CREATE_SUSPENDED|CREATE_UNICODE_ENVIRONMENT|EXTENDED_STARTUPINFO_PRESENT|CREATE_NO_WINDOW,
                   environment,working,&startup.StartupInfo,child);
  DeleteProcThreadAttributeList(startup.lpAttributeList);
  free(startup.lpAttributeList);
  return created;
}

static int ready_to_resume(const PROCESS_INFORMATION *child,HANDLE streams[3]) {
  BOOL member=FALSE;
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
  DWORD flags;
  REQUIRE(private_job() && IsProcessInJob(child->hProcess,job,&member) && member);
  REQUIRE(account(&info) && info.ActiveProcesses==1 && info.TotalProcesses==1);
  REQUIRE(GetProcessId(child->hProcess)==child->dwProcessId &&
          GetProcessIdOfThread(child->hThread)==child->dwProcessId &&
          GetThreadId(child->hThread)==child->dwThreadId &&
          WaitForSingleObject(child->hProcess,0)==WAIT_TIMEOUT);
  for(int i=0;i<3;i++){
    REQUIRE(GetHandleInformation(streams[i],&flags) && (flags&HANDLE_FLAG_INHERIT) &&
            GetFileType(streams[i])==FILE_TYPE_PIPE);
  }
  REQUIRE(GetHandleInformation(control,&flags) && !(flags&HANDLE_FLAG_INHERIT));
  return consistent(RESUME_WRITER) && quiet_control();
}

/* EOF also requests cancellation. There is no job-scoped SIGTERM on Windows.
 * Never signal a PID, an unrelated console group or an inherited parent job. */
static int check_control(int *stopping) {
  if(*stopping)return 1;
  DWORD pending,got,code=125;
  if(PeekNamedPipe(control,NULL,0,NULL,&pending,NULL)){
    if(!pending)return 1;
    char request;
    REQUIRE(ReadFile(control,&request,1,&got,NULL) && got==1);
    REQUIRE(request=='T' || request=='K');
    code=request=='T' ? 143 : 137;
  }else{
    DWORD error=GetLastError();
    REQUIRE(error==ERROR_BROKEN_PIPE || error==ERROR_PIPE_NOT_CONNECTED || error==ERROR_NO_DATA);
  }
  *stopping=1;
  return TerminateJobObject(job,code);
}

static int watch_writer(HANDLE leader,int stopping,DWORD *result) {
  for(;;){
    if(leader){
      DWORD wait=WaitForSingleObject(leader,0);
      REQUIRE(wait==WAIT_OBJECT_0 || wait==WAIT_TIMEOUT);
      if(wait==WAIT_OBJECT_0){
        /* Accounting can retain an exited process until references close. */
        REQUIRE(GetExitCodeProcess(leader,result) && CloseHandle(leader));
        leader=NULL;
      }
    }
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    REQUIRE(account(&info));
    enum Observation status=observe(&census,info.TotalProcesses,info.ActiveProcesses,!leader);
    REQUIRE(status!=UNCERTAIN);
    if(status==DRAINED)return 1;
    REQUIRE(check_control(&stopping));
    Sleep(20);
  }
}

static int supervise_writer(DWORD *result) {
  PROCESS_INFORMATION child={0};
  HANDLE streams[3]={0};
  if(!prepare_launch() || !prepare_job() || !suspended(&child,streams))return 1;
  REQUIRE(enter_namespace());
  int started=ready_to_resume(&child,streams) && ResumeThread(child.hThread)==1;
  REQUIRE(ReleaseMutex(gate));
  if(!started)REQUIRE(TerminateJobObject(job,125));
  REQUIRE(CloseHandle(child.hThread));
  for(int i=0;i<3;i++){
    REQUIRE(CloseHandle(streams[i]));
    _close(i);
  }
  return watch_writer(child.hProcess,!started,result);
}

static int retire_writer(void) {
  REQUIRE(enter_namespace() && consistent(RETIRE_WRITER));
  if(census.total){
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    REQUIRE(private_job() && account(&info) && confirmed(&census,info.TotalProcesses,info.ActiveProcesses));
  }
  /* The original retire() re-enters this mutex. Hold it across the final
   * accounting check and removal of the exact locked generation. */
  REQUIRE(retire() && GetFileAttributesW(lease)==INVALID_FILE_ATTRIBUTES &&
          GetLastError()==ERROR_FILE_NOT_FOUND);
  return ReleaseMutex(gate);
}

static int notify(char code) {
  DWORD sent;
  return WriteFile(control,&code,1,&sent,NULL) && sent==1;
}

static int writer(void) {
  control=(HANDLE)_get_osfhandle(CONTROL);
  if(GetFileType(control)!=FILE_TYPE_PIPE || !SetHandleInformation(control,HANDLE_FLAG_INHERIT,0) ||
     _setmode(CONTROL,_O_BINARY)==-1)return 125;
  FILE *input=_fdopen(CONTROL,"rb");
  if(!input || setvbuf(input,NULL,_IONBF,0) || !read_request(input) ||
     !field(input,sponsor,sizeof sponsor) || !valid_nonce(sponsor) || !publish_writer())return 125;
  DWORD result=125;
  if(notify('P') && read_launch(input,&launch) && !supervise_writer(&result))return 125;
  if(!retire_writer())return 125;
  (void)notify('Q');
  return (int)result;
}

int main(int argc,char **argv) {
  if(argc==2 && !strcmp(argv[1],"--writer"))return writer();
  return checkout_lease_main(argc,argv);
}
#endif

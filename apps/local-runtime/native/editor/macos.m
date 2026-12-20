// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0093. This addon belongs to the supervised daemon only. No registered
// identifiers, file paths, native errors or executable names leave the host.
#define NAPI_VERSION 8
#include <node_api.h>
#import <AppKit/AppKit.h>
#import <CommonCrypto/CommonDigest.h>
#import <Security/Security.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

// All three values come from the same reviewed build row. There are no defaults.
static NSDictionary *publisher(NSString *editor) {
#ifdef OCW_VSCODE_BUNDLE
  if ([editor isEqualToString:@"vscode"])
    return @{@"id": @OCW_VSCODE_BUNDLE, @"team": @OCW_VSCODE_TEAM, @"exe": @OCW_VSCODE_EXECUTABLE};
#endif
#ifdef OCW_CURSOR_BUNDLE
  if ([editor isEqualToString:@"cursor"])
    return @{@"id": @OCW_CURSOR_BUNDLE, @"team": @OCW_CURSOR_TEAM, @"exe": @OCW_CURSOR_EXECUTABLE};
#endif
  return nil;
}

static BOOL canonical(NSString *path, struct stat *info) {
  char actual[PATH_MAX];
  const char *name = path.fileSystemRepresentation;
  return name && name[0] == '/' && realpath(name, actual) && !strcmp(name, actual) &&
         lstat(name, info) == 0 && !S_ISLNK(info->st_mode);
}

static NSArray *identity(NSString *path, BOOL directory) {
  struct stat st;
  if (!canonical(path, &st) || (st.st_uid != 0 && st.st_uid != geteuid()) ||
      (st.st_mode & 0022) || (directory ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode) || st.st_nlink != 1))
    return nil;
  return @[path, @(st.st_dev), @(st.st_ino), @(st.st_size), @(st.st_ctimespec.tv_sec),
           @(st.st_ctimespec.tv_nsec), @(st.st_mtimespec.tv_sec), @(st.st_mtimespec.tv_nsec)];
}

static NSString *fingerprint(NSArray *values) {
  NSData *data = [NSPropertyListSerialization dataWithPropertyList:values
                                                            format:NSPropertyListBinaryFormat_v1_0
                                                           options:0 error:nil];
  if (!data.length || data.length > 65536) return nil;
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *text = [NSMutableString stringWithCapacity:64];
  for (size_t i = 0; i < sizeof digest; i++) [text appendFormat:@"%02x", digest[i]];
  return text;
}

// Full signature validation occurs on a worker before and after the claim.
// The synchronous last check compares the same code directory and file stamps.
static NSDictionary *signingInfo(NSURL *app, NSDictionary *pin, BOOL validate) {
  SecStaticCodeRef code = NULL;
  SecRequirementRef requirement = NULL;
  CFDictionaryRef info = NULL;
  if (SecStaticCodeCreateWithPath((__bridge CFURLRef)app, kSecCSDefaultFlags, &code) != errSecSuccess)
    return nil;
  @try {
    if (validate) {
      NSString *rule = [NSString stringWithFormat:
          @"anchor apple generic and identifier \"%@\" and certificate leaf[subject.OU] = \"%@\"",
          pin[@"id"], pin[@"team"]];
      SecCSFlags checks = kSecCSStrictValidate | kSecCSCheckAllArchitectures |
                          kSecCSCheckNestedCode | kSecCSNoNetworkAccess;
      if (SecRequirementCreateWithString((__bridge CFStringRef)rule, kSecCSDefaultFlags, &requirement) !=
              errSecSuccess ||
          SecStaticCodeCheckValidity(code, checks, requirement) != errSecSuccess)
        return nil;
    }
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess) return nil;
    return CFBridgingRelease(info);
  } @finally {
    if (requirement) CFRelease(requirement);
    CFRelease(code);
  }
}

static BOOL declaresScheme(NSDictionary *plist, NSString *editor) {
  NSArray *types = plist[@"CFBundleURLTypes"];
  if (![types isKindOfClass:NSArray.class]) return NO;
  for (NSDictionary *type in types) {
    NSArray *schemes = type[@"CFBundleURLSchemes"];
    if ([schemes isKindOfClass:NSArray.class] && [schemes containsObject:editor]) return YES;
  }
  return NO;
}

@interface OCWEditorTarget : NSObject
@property(copy) NSURL *app;
@property(copy) NSString *identifier;
@property(copy) NSString *binary;
@property(copy) NSData *cdhash;
@property(copy) NSString *key;
@end

@implementation OCWEditorTarget
@end

static BOOL matchesProcess(NSRunningApplication *application, OCWEditorTarget *target) {
  if (!application || application.terminated || application.processIdentifier <= 0 ||
      ![application.bundleIdentifier isEqualToString:target.identifier] ||
      ![application.bundleURL.path isEqualToString:target.app.path] ||
      ![application.executableURL.path isEqualToString:target.binary])
    return NO;
  // An update can leave an older image running at the same bundle URL.
  NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid: @(application.processIdentifier)};
  SecCodeRef running = NULL;
  CFDictionaryRef info = NULL;
  if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, kSecCSDefaultFlags,
                                     &running) != errSecSuccess)
    return NO;
  @try {
    if (SecCodeCheckValidity(running, kSecCSNoNetworkAccess, NULL) != errSecSuccess ||
        SecCodeCopySigningInformation((SecStaticCodeRef)running, kSecCSDefaultFlags, &info) != errSecSuccess)
      return NO;
    NSDictionary *signature = CFBridgingRelease(info);
    return [signature[(__bridge NSString *)kSecCodeInfoUnique] isEqual:target.cdhash] && !application.terminated;
  } @finally {
    CFRelease(running);
  }
}

static OCWEditorTarget *registration(NSString *editor, BOOL validate) {
  NSDictionary *pin = publisher(editor);
  if (!pin) return nil;
  NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
  NSURL *scheme = [NSURL URLWithString:[editor stringByAppendingString:@"://file/"]];
  NSArray<NSURL *> *choices = [workspace URLsForApplicationsToOpenURL:scheme];
  NSURL *app = [workspace URLForApplicationToOpenURL:scheme];
  NSNumber *local = nil;
  if (choices.count != 1 || !app.isFileURL || ![choices.firstObject isEqual:app] ||
      ![app.pathExtension isEqualToString:@"app"] ||
      ![app getResourceValue:&local forKey:NSURLVolumeIsLocalKey error:nil] || !local.boolValue)
    return nil;
  NSString *plist = [app.path stringByAppendingPathComponent:@"Contents/Info.plist"];
  NSString *binary = [[app.path stringByAppendingPathComponent:@"Contents/MacOS"]
      stringByAppendingPathComponent:pin[@"exe"]];
  NSArray *bundleID = identity(app.path, YES);
  NSArray *plistID = identity(plist, NO);
  NSArray *binaryID = identity(binary, NO);
  if (!bundleID || !plistID || !binaryID || access(binary.fileSystemRepresentation, X_OK)) return nil;
  NSDictionary *info = signingInfo(app, pin, validate);
  NSDictionary *properties = info[(__bridge NSString *)kSecCodeInfoPList];
  NSURL *executable = info[(__bridge NSString *)kSecCodeInfoMainExecutable];
  NSData *cdhash = info[(__bridge NSString *)kSecCodeInfoUnique];
  if (![cdhash isKindOfClass:NSData.class] || !cdhash.length ||
      ![info[(__bridge NSString *)kSecCodeInfoIdentifier] isEqual:pin[@"id"]] ||
      ![info[(__bridge NSString *)kSecCodeInfoTeamIdentifier] isEqual:pin[@"team"]] ||
      ![properties[@"CFBundleIdentifier"] isEqual:pin[@"id"]] ||
      ![properties[@"CFBundleExecutable"] isEqual:pin[@"exe"]] ||
      ![executable.path isEqualToString:binary] || !declaresScheme(properties, editor))
    return nil;
  OCWEditorTarget *target = [OCWEditorTarget new];
  target.app = app;
  target.identifier = pin[@"id"];
  target.binary = binary;
  target.cdhash = cdhash;
  target.key = fingerprint(@[editor, pin[@"id"], pin[@"team"], cdhash, bundleID, plistID, binaryID]);
  if (!target.key) return nil;
  NSArray *running = [NSRunningApplication runningApplicationsWithBundleIdentifier:target.identifier];
  if (running.count > 1 || (running.count == 1 && !matchesProcess(running.firstObject, target))) return nil;
  return target;
}

static napi_value booleanValue(napi_env env, BOOL value) {
  napi_value result = NULL;
  napi_get_boolean(env, value, &result);
  return result;
}

static NSString *text(napi_env env, napi_value value, size_t maximum) {
  size_t size = 0;
  char bytes[8193];
  if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok ||
      !size || size > maximum || size >= sizeof bytes ||
      napi_get_value_string_utf8(env, value, bytes, sizeof bytes, NULL) != napi_ok ||
      size != strlen(bytes))
    return nil;
  return [[NSString alloc] initWithBytes:bytes length:size encoding:NSUTF8StringEncoding];
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  char editor[7];
  char key[65];
} Inspection;

static void inspectRegistration(napi_env env, void *data) {
  Inspection *job = data;
  @autoreleasepool {
    @try {
      NSString *editor = [NSString stringWithUTF8String:job->editor];
      OCWEditorTarget *target = registration(editor, YES);
      if (target.key.length == 64) memcpy(job->key, target.key.UTF8String, sizeof job->key);
    } @catch (NSException *error) {
      job->key[0] = '\0';
    }
  }
}

static void inspectionComplete(napi_env env, napi_status status, void *data) {
  Inspection *job = data;
  napi_value result;
  if (status != napi_ok || !job->key[0] || napi_create_string_utf8(env, job->key, 64, &result) != napi_ok)
    napi_get_null(env, &result);
  napi_resolve_deferred(env, job->deferred, result);
  napi_delete_async_work(env, job->work);
  free(job);
}

static napi_value inspect(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2;
    napi_value args[2], result, label, promise;
    napi_get_null(env, &result);
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 1) return result;
    NSString *editor = text(env, args[0], 6);
    if (!publisher(editor) || napi_create_string_utf8(env, "editor.inspect", NAPI_AUTO_LENGTH, &label) != napi_ok)
      return result;
    Inspection *job = calloc(1, sizeof *job);
    if (!job) return result;
    memcpy(job->editor, editor.UTF8String, sizeof job->editor);
    if (napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
        napi_create_async_work(env, NULL, label, inspectRegistration, inspectionComplete, job, &job->work) != napi_ok ||
        napi_queue_async_work(env, job->work) != napi_ok) {
      if (job->work) napi_delete_async_work(env, job->work);
      free(job);
      return result;
    }
    return promise;
  }
}

static napi_value current(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    @try {
      size_t argc = 3;
      napi_value args[3];
      if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2)
        return booleanValue(env, NO);
      NSString *editor = text(env, args[0], 6);
      NSString *key = text(env, args[1], 64);
      return booleanValue(env, key.length == 64 && [registration(editor, NO).key isEqualToString:key]);
    } @catch (NSException *error) {
      return booleanValue(env, NO);
    }
  }
}

static NSURL *fileDestination(NSString *editor, NSString *uri) {
  if (![uri hasPrefix:[editor stringByAppendingString:@"://file/"]]) return nil;
  NSURLComponents *parts = [NSURLComponents componentsWithString:uri];
  NSURL *url = parts.URL;
  if (!url || ![url.absoluteString isEqualToString:uri] || ![parts.scheme isEqualToString:editor] ||
      ![parts.host isEqualToString:@"file"] || parts.user || parts.password || parts.port ||
      parts.query || parts.fragment || ![parts.path hasPrefix:@"/"] ||
      [parts.path containsString:@"\\"] ||
      [parts.path rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
    return nil;
  struct stat st;
  return canonical(parts.path, &st) && S_ISREG(st.st_mode) && st.st_nlink == 1 ? url : nil;
}

// AppKit completes on a concurrent queue. Only the Node thread resolves the
// promise, and it receives a boolean rather than a URL or an OS error.
static void handoffComplete(napi_env env, napi_value callback, void *context, void *data) {
  if (env) napi_resolve_deferred(env, (napi_deferred)context, booleanValue(env, data != NULL));
}

static napi_value openFile(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_threadsafe_function completion = NULL;
    @try {
      size_t argc = 4;
      napi_value args[4], promise, label;
      napi_deferred deferred;
      if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 3)
        return booleanValue(env, NO);
      NSString *editor = text(env, args[0], 6);
      NSString *key = text(env, args[1], 64);
      if (!publisher(editor) || key.length != 64) return booleanValue(env, NO);
      NSURL *url = fileDestination(editor, text(env, args[2], 8192));
      OCWEditorTarget *target = registration(editor, NO);
      if (!url || ![target.key isEqualToString:key]) return booleanValue(env, NO);
      NSWorkspaceOpenConfiguration *options = [NSWorkspaceOpenConfiguration configuration];
      options.promptsUserIfNeeded = NO;
      options.addsToRecentItems = NO;
      options.allowsRunningApplicationSubstitution = NO;
      if (napi_create_string_utf8(env, "editor.open", NAPI_AUTO_LENGTH, &label) != napi_ok ||
          napi_create_promise(env, &deferred, &promise) != napi_ok ||
          napi_create_threadsafe_function(env, NULL, NULL, label, 1, 1, NULL, NULL, deferred, handoffComplete,
                                          &completion) != napi_ok)
        return booleanValue(env, NO);
      napi_unref_threadsafe_function(env, completion);
      [NSWorkspace.sharedWorkspace openURLs:@[url] withApplicationAtURL:target.app configuration:options
          completionHandler:^(NSRunningApplication *app, NSError *error) {
            BOOL accepted = NO;
            @try {
              accepted = !error && matchesProcess(app, target);
            } @catch (NSException *exception) {
              accepted = NO;
            }
            napi_status sent = napi_call_threadsafe_function(completion, (void *)(uintptr_t)accepted,
                                                              napi_tsfn_nonblocking);
            if (sent != napi_closing) napi_release_threadsafe_function(completion, napi_tsfn_release);
          }];
      return promise;
    } @catch (NSException *error) {
      if (completion) napi_release_threadsafe_function(completion, napi_tsfn_abort);
      return booleanValue(env, NO);
    }
  }
}

NAPI_MODULE_INIT() {
  napi_value protocol;
  if (napi_create_uint32(env, 1, &protocol) != napi_ok) return NULL;
  napi_property_descriptor properties[] = {
    {.utf8name = "protocol", .value = protocol},
    {.utf8name = "inspect", .method = inspect},
    {.utf8name = "current", .method = current},
    {.utf8name = "open", .method = openFile},
  };
  return napi_define_properties(env, exports, sizeof properties / sizeof properties[0], properties) == napi_ok
             ? exports : NULL;
}

#include "bindings/bindings.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

extern "C" void plip_ios_stage_open_document(const void *url);
extern "C" void plip_ios_scan_document_inbox();
extern "C" void plip_ios_configure_document_import(void (*install)(), void (*scan)());

static void stageDocument(NSURL *url) {
    // Keep the system's NSURL, which contains the security scope lost by a string round trip.
    plip_ios_stage_open_document((__bridge const void *)url);
}

static void installSceneDocumentHandlers() {
    Class delegate = NSClassFromString(@"TaoSceneDelegate");
    SEL connect = @selector(scene:willConnectToSession:options:);
    if (Method method = class_getInstanceMethod(delegate, connect)) {
        auto original = (void (*)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *))
            method_getImplementation(method);
        method_setImplementation(method, imp_implementationWithBlock(
            ^(id self, UIScene *scene, UISceneSession *session, UISceneConnectionOptions *options) {
                original(self, connect, scene, session, options);
                for (UIOpenURLContext *context in options.URLContexts) {
                    if (context.URL.isFileURL) stageDocument(context.URL);
                }
            }));
    }
    SEL open = @selector(scene:openURLContexts:);
    if (Method method = class_getInstanceMethod(delegate, open)) {
        auto original = (void (*)(id, SEL, UIScene *, NSSet<UIOpenURLContext *> *))
            method_getImplementation(method);
        method_setImplementation(method, imp_implementationWithBlock(
            ^(id self, UIScene *scene, NSSet<UIOpenURLContext *> *contexts) {
                NSMutableSet<UIOpenURLContext *> *remaining = [NSMutableSet set];
                for (UIOpenURLContext *context in contexts) {
                    if (context.URL.isFileURL) stageDocument(context.URL);
                    else [remaining addObject:context];
                }
                if (remaining.count) original(self, open, scene, remaining);
            }));
    }
}

static void installDocumentDelegate() {
    // Tao registers both classes before UIApplicationMain. Hook the scene class before
    // UIKit restores any existing session, which can skip scene configuration.
    installSceneDocumentHandlers();
    Class delegate = NSClassFromString(@"AppDelegate");
    SEL open = @selector(application:openURL:options:);
    if (Method method = class_getInstanceMethod(delegate, open)) {
        auto original = (BOOL (*)(id, SEL, UIApplication *, NSURL *, NSDictionary *))
            method_getImplementation(method);
        method_setImplementation(method, imp_implementationWithBlock(
            ^BOOL(id self, UIApplication *app, NSURL *url, NSDictionary *options) {
                if (!url.isFileURL) return original(self, open, app, url, options);
                stageDocument(url);
                return YES;
            }));
    }
}

int main(int argc, char * argv[]) {
    plip_ios_configure_document_import(installDocumentDelegate, plip_ios_scan_document_inbox);
    plip_ios_scan_document_inbox();
    ffi::start_app();
    return 0;
}

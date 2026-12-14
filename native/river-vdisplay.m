// Headless macOS Virtual Display helper using CoreGraphics CGVirtualDisplay (private SPI).
// Usage: river-vdisplay <width-points> <height-points> [name]
// Prints one JSON line {ok, display_id, width, height, hidpi} and keeps the display alive until stdin closes or SIGTERM.
// Build: clang -fobjc-arc -framework Foundation -framework CoreGraphics -o native/build/river-vdisplay native/river-vdisplay.m
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <signal.h>

@interface CGVirtualDisplayDescriptor : NSObject
@property (retain, nonatomic) dispatch_queue_t queue;
@property (retain, nonatomic) NSString *name;
@property (nonatomic) unsigned int maxPixelsHigh;
@property (nonatomic) unsigned int maxPixelsWide;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) unsigned int serialNum;
@property (nonatomic) unsigned int productID;
@property (nonatomic) unsigned int vendorID;
@property (copy, nonatomic) void (^terminationHandler)(id, id);
@end
@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
@end
@interface CGVirtualDisplaySettings : NSObject
@property (retain, nonatomic) NSArray *modes;
@property (nonatomic) unsigned int hiDPI;
@end
@interface CGVirtualDisplay : NSObject
@property (readonly, nonatomic) unsigned int displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

static void out(NSDictionary *d) {
  NSData *j = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
  fwrite(j.bytes, 1, j.length, stdout); fputc('\n', stdout); fflush(stdout);
}
static void quit(int s) { (void)s; exit(0); }

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 3) { out(@{ @"ok": @NO, @"error": @"usage: river-vdisplay <width-points> <height-points> [name]" }); return 2; }
    unsigned int w = (unsigned int)atoi(argv[1]), h = (unsigned int)atoi(argv[2]);
    if (w < 320 || h < 320 || w > 4096 || h > 4096) { out(@{ @"ok": @NO, @"error": @"size out of range (320..4096 points)" }); return 2; }
    NSString *name = argc > 3 ? [NSString stringWithUTF8String:argv[3]] : @"RIVER CUA Space";
    Class D = NSClassFromString(@"CGVirtualDisplayDescriptor"), V = NSClassFromString(@"CGVirtualDisplay"),
          S = NSClassFromString(@"CGVirtualDisplaySettings"), M = NSClassFromString(@"CGVirtualDisplayMode");
    if (!D || !V || !S || !M) { out(@{ @"ok": @NO, @"error": @"CGVirtualDisplay is not available on this macOS" }); return 3; }

    CGVirtualDisplayDescriptor *desc = [[D alloc] init];
    desc.queue = dispatch_get_main_queue();
    desc.name = name;
    desc.maxPixelsWide = w * 2; desc.maxPixelsHigh = h * 2;   // Retina 2x scale
    desc.sizeInMillimeters = CGSizeMake(w * 25.4 / 220.0 * 2, h * 25.4 / 220.0 * 2);
    desc.serialNum = 0x52564552; desc.productID = 0x1001; desc.vendorID = 0x5256;   // "RVER"
    desc.terminationHandler = ^(id a, id b) { (void)a; (void)b; exit(0); };
    CGVirtualDisplay *disp = [[V alloc] initWithDescriptor:desc];
    if (!disp || !disp.displayID) { out(@{ @"ok": @NO, @"error": @"could not create the virtual display" }); return 4; }

    CGVirtualDisplaySettings *set = [[S alloc] init];
    set.hiDPI = 1;
    set.modes = @[ [[M alloc] initWithWidth:w * 2 height:h * 2 refreshRate:60], [[M alloc] initWithWidth:w height:h refreshRate:60] ];
    if (![disp applySettings:set]) { out(@{ @"ok": @NO, @"error": @"could not apply display settings" }); return 5; }

    // Select HiDPI Retina display mode (w x h points backed by 2w x 2h pixels)
    CGDirectDisplayID id = disp.displayID;
    BOOL hidpi = NO;
    NSDictionary *opts = @{ (__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes: @YES };
    for (int tries = 0; tries < 20 && !hidpi; tries++) {
      CFArrayRef modes = CGDisplayCopyAllDisplayModes(id, (__bridge CFDictionaryRef)opts);
      for (CFIndex i = 0; modes && i < CFArrayGetCount(modes); i++) {
        CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
        if (CGDisplayModeGetWidth(m) == w && CGDisplayModeGetHeight(m) == h && CGDisplayModeGetPixelWidth(m) == w * 2) {
          // Direct mode switch with display-config transaction fallback
          CGError e = CGDisplaySetDisplayMode(id, m, NULL);
          if (e != kCGErrorSuccess) {
            CGDisplayConfigRef cfg;
            if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess) {
              CGConfigureDisplayWithDisplayMode(cfg, id, m, NULL);
              e = CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
            }
          }
          if (e == kCGErrorSuccess) { hidpi = YES; break; }
        }
      }
      if (modes) CFRelease(modes);
      if (!hidpi) [NSThread sleepForTimeInterval:0.1];
    }
    CGRect b = CGDisplayBounds(id);
    NSMutableArray *seen = [NSMutableArray array];   // Diagnostic mode list when HiDPI mode is unavailable
    if (!hidpi) {
      CFArrayRef modes = CGDisplayCopyAllDisplayModes(id, (__bridge CFDictionaryRef)opts);
      for (CFIndex i = 0; modes && i < CFArrayGetCount(modes) && i < 12; i++) {
        CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
        [seen addObject:[NSString stringWithFormat:@"%zux%zu@%zu", CGDisplayModeGetWidth(m), CGDisplayModeGetHeight(m), CGDisplayModeGetPixelWidth(m)]];
      }
      if (modes) CFRelease(modes);
    }
    out(@{ @"ok": @YES, @"modes": seen, @"display_id": @(id), @"width": @(b.size.width), @"height": @(b.size.height), @"x": @(b.origin.x), @"y": @(b.origin.y), @"hidpi": @(hidpi) });

    signal(SIGTERM, quit); signal(SIGINT, quit); signal(SIGHUP, quit);
    // Exit automatically when parent closes stdin so no orphan virtual display remains
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ char buf[64]; while (fread(buf, 1, sizeof buf, stdin) > 0) {} exit(0); });
    [[NSRunLoop mainRunLoop] run];
    (void)disp;
  }
  return 0;
}

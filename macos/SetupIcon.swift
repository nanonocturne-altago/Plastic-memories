import AppKit

let width = 1024
let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: width,
                             bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                             colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
NSGraphicsContext.current?.imageInterpolation = .high

let inset = NSRect(x: 94, y: 94, width: 836, height: 836)
let icon = NSBezierPath(roundedRect: inset, xRadius: 192, yRadius: 192)
NSGradient(colors: [
    NSColor(srgbRed: 0.08, green: 0.27, blue: 0.75, alpha: 1),
    NSColor(srgbRed: 0.05, green: 0.47, blue: 0.96, alpha: 1),
    NSColor(srgbRed: 0.32, green: 0.67, blue: 1, alpha: 1),
])!.draw(in: icon, angle: 112)

let edge = NSBezierPath(roundedRect: inset.insetBy(dx: 2, dy: 2), xRadius: 189, yRadius: 189)
NSColor.white.withAlphaComponent(0.31).setStroke()
edge.lineWidth = 3
edge.stroke()

let fish = NSBezierPath()
fish.move(to: NSPoint(x: 344, y: 512))
fish.curve(to: NSPoint(x: 586, y: 670), controlPoint1: NSPoint(x: 398, y: 606), controlPoint2: NSPoint(x: 494, y: 668))
fish.curve(to: NSPoint(x: 756, y: 534), controlPoint1: NSPoint(x: 699, y: 671), controlPoint2: NSPoint(x: 767, y: 612))
fish.curve(to: NSPoint(x: 586, y: 403), controlPoint1: NSPoint(x: 749, y: 452), controlPoint2: NSPoint(x: 677, y: 406))
fish.curve(to: NSPoint(x: 344, y: 512), controlPoint1: NSPoint(x: 499, y: 400), controlPoint2: NSPoint(x: 400, y: 440))
fish.close()

let tail = NSBezierPath()
tail.move(to: NSPoint(x: 402, y: 512))
tail.curve(to: NSPoint(x: 261, y: 603), controlPoint1: NSPoint(x: 368, y: 564), controlPoint2: NSPoint(x: 289, y: 600))
tail.curve(to: NSPoint(x: 286, y: 509), controlPoint1: NSPoint(x: 253, y: 574), controlPoint2: NSPoint(x: 270, y: 531))
tail.curve(to: NSPoint(x: 262, y: 411), controlPoint1: NSPoint(x: 272, y: 486), controlPoint2: NSPoint(x: 256, y: 441))
tail.curve(to: NSPoint(x: 402, y: 512), controlPoint1: NSPoint(x: 303, y: 421), controlPoint2: NSPoint(x: 379, y: 461))
tail.close()
NSColor.white.setFill()
tail.fill()
fish.fill()

NSColor(srgbRed: 0.11, green: 0.33, blue: 0.77, alpha: 1).setFill()
NSBezierPath(ovalIn: NSRect(x: 655, y: 550, width: 30, height: 30)).fill()
NSColor(srgbRed: 0.74, green: 0.88, blue: 1, alpha: 0.9).setFill()
NSBezierPath(ovalIn: NSRect(x: 775, y: 641, width: 35, height: 35)).fill()
NSBezierPath(ovalIn: NSRect(x: 814, y: 703, width: 23, height: 23)).fill()

NSGraphicsContext.restoreGraphicsState()
let target = URL(fileURLWithPath: CommandLine.arguments[1])
try bitmap.representation(using: .png, properties: [:])!.write(to: target)

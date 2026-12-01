// Makes the 1024×1024 macOS icon master from a square image: macOS doesn't mask app icons, so the
// artwork must already be a rounded rectangle on a transparent canvas, inset per Apple's grid
// (824×824 tile centred, ~185 pt corner radius). sips can't draw alpha, hence this helper.
//
//   swift scripts/mac-icon-tile.swift <input.png> <output.png>
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count == 3, let source = NSImage(contentsOfFile: args[1]),
    let cg = source.cgImage(forProposedRect: nil, context: nil, hints: nil)
else {
    FileHandle.standardError.write(Data("usage: mac-icon-tile.swift <input.png> <output.png>\n".utf8))
    exit(1)
}

let size = 1024
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let ctx = CGContext(
    data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.interpolationQuality = .high

// Soft drop shadow like Apple's own icons.
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: CGColor(gray: 0, alpha: 0.3))
ctx.addPath(CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil))
ctx.setFillColor(CGColor(gray: 1, alpha: 1))
ctx.fillPath()
ctx.restoreGState()

ctx.addPath(CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil))
ctx.clip()
ctx.draw(cg, in: tile)

let out = NSBitmapImageRep(cgImage: ctx.makeImage()!)
try! out.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))

import AppKit

// 1024×1024 macOS app icon: rounded "squircle" on the Apple icon grid (824 pt body),
// indigo gradient, a subtle bridge arc, and the Telugu syllable వా.
let size: CGFloat = 1024
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
guard let ctx = NSGraphicsContext.current?.cgContext else { fatalError("no context") }

let inset: CGFloat = 100
let body = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
let path = CGPath(roundedRect: body, cornerWidth: 185, cornerHeight: 185, transform: nil)

// Soft drop shadow.
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 36, color: NSColor.black.withAlphaComponent(0.28).cgColor)
ctx.addPath(path)
ctx.setFillColor(NSColor.black.cgColor)
ctx.fillPath()
ctx.restoreGState()

// Gradient body.
ctx.saveGState()
ctx.addPath(path)
ctx.clip()
let colors = [
    NSColor(srgbRed: 0.49, green: 0.50, blue: 0.97, alpha: 1).cgColor,
    NSColor(srgbRed: 0.29, green: 0.27, blue: 0.80, alpha: 1).cgColor,
] as CFArray
let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colors, locations: [0, 1])!
ctx.drawLinearGradient(gradient, start: CGPoint(x: body.minX, y: body.maxY), end: CGPoint(x: body.maxX, y: body.minY), options: [])

// Top sheen.
let sheen = [NSColor.white.withAlphaComponent(0.18).cgColor, NSColor.white.withAlphaComponent(0).cgColor] as CFArray
let sheenGradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: sheen, locations: [0, 1])!
ctx.drawLinearGradient(sheenGradient, start: CGPoint(x: 0, y: body.maxY), end: CGPoint(x: 0, y: body.midY), options: [])

ctx.restoreGState()

// Glyph.
let font = NSFont(name: "Kohinoor Telugu Semibold", size: 430) ?? NSFont(name: "KohinoorTelugu-Semibold", size: 430) ?? NSFont.systemFont(ofSize: 430, weight: .semibold)
let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
let text = NSAttributedString(string: "వా", attributes: attrs)
let bounds = text.boundingRect(with: NSSize(width: size, height: size), options: [.usesLineFragmentOrigin])
text.draw(at: NSPoint(x: (size - bounds.width) / 2, y: (size - bounds.height) / 2 + 20))

image.unlockFocus()

guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) else {
    fatalError("encode failed")
}
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon.png"
try png.write(to: URL(fileURLWithPath: out))
print("wrote \(out) using font \(font.fontName)")

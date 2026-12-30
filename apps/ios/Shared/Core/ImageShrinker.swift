import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// 图片一律先压到最长边 1600 像素再存。只用 ImageIO，分享扩展里也能跑，不会把原图整张解进内存。
enum ImageShrinker {
    static let longestSide = 1600

    /// 重新编码时不带原来的拍摄地点等信息。读不出来的内容返回空。
    static func jpeg(from data: Data, longestSide: Int = ImageShrinker.longestSide) -> Data? {
        source(data).flatMap { jpeg(from: $0, longestSide: longestSide) }
    }

    static func source(_ data: Data) -> CGImageSource? {
        CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
    }

    static func source(_ file: URL) -> CGImageSource? {
        CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary)
    }

    /// 直接出缩好的位图，只用来显示的不必先编码成 JPEG。
    static func thumbnail(from source: CGImageSource, longestSide: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: longestSide
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    static func jpeg(from source: CGImageSource, longestSide: Int = ImageShrinker.longestSide) -> Data? {
        thumbnail(from: source, longestSide: longestSide).flatMap { jpeg($0) }
    }

    static func jpeg(_ image: CGImage) -> Data? {
        let output = NSMutableData()
        guard let target = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(target, flattened(image) ?? image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        return CGImageDestinationFinalize(target) ? output as Data : nil
    }

    static func isAnimated(_ source: CGImageSource) -> Bool {
        CGImageSourceGetType(source) as String? == UTType.gif.identifier && CGImageSourceGetCount(source) > 1
    }

    /// JPEG 没有透明通道，透明处先垫白，不然会变黑。
    private static func flattened(_ image: CGImage) -> CGImage? {
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: return image
        default: break
        }
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let frame = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(frame)
        context.draw(image, in: frame)
        return context.makeImage()
    }
}

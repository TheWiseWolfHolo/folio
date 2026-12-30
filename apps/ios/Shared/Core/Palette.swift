import SwiftUI
import UIKit

enum Palette {
    static let canvas = adaptive(0xEFEBE3, 0x12110F)
    static let well = adaptive(0xE5E0D5, 0x211F1B)
    static let surface = adaptive(0xFBF9F5, 0x1E1C19)
    static let ink = adaptive(0x1A1815, 0xF2EFE9)
    static let ink2 = adaptive(0x4B4740, 0xB6B1A7)
    static let muted = adaptive(0x635E55, 0xACA69B)
    static let line = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.10) : UIColor(white: 0, alpha: 0.10)
    })
    static let signal = adaptive(0xD84920, 0xF0643C)
    /// 小字号用的朱砂色，比 signal 深一档，保证在纸面上够清楚。
    static let signalText = adaptive(0xB83A18, 0xF58460)
    static let sage = adaptive(0x2B7055, 0x62BA98)
    static let danger = adaptive(0xB83227, 0xF07264)

    /// 分组的矿物色。深浅两套都按小字号的对比度调过。
    static func tone(_ tone: ListTone) -> Color {
        switch tone {
        case .ink: adaptive(0x4B4740, 0xCBC6BC)
        case .vermilion: signalText
        case .sage: adaptive(0x1F6B50, 0x58C49A)
        case .amber: adaptive(0x7D4F12, 0xDFA453)
        case .cobalt: adaptive(0x2D5380, 0x7BA8D9)
        case .plum: adaptive(0x6D466B, 0xC293BE)
        }
    }

    private static func adaptive(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in rgb(traits.userInterfaceStyle == .dark ? dark : light) })
    }

    private static func rgb(_ hex: UInt32) -> UIColor {
        UIColor(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// 纸面底色加左上角一道窗光。
struct PaperBackground: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ZStack {
            Palette.canvas
            RadialGradient(colors: [(scheme == .dark ? Color(red: 1, green: 0.89, blue: 0.72).opacity(0.10) : .white.opacity(0.75)), .clear],
                           center: UnitPoint(x: 0.12, y: 0), startRadius: 0, endRadius: 520)
            RadialGradient(colors: [Palette.signal.opacity(scheme == .dark ? 0.05 : 0.04), .clear],
                           center: UnitPoint(x: 1, y: 0.9), startRadius: 0, endRadius: 420)
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

/// 图标里的三笔 F，按 icon.svg 的坐标绘制（32×32）。
struct FolioMark: View {
    var size: CGFloat = 28

    var body: some View {
        Canvas { context, canvas in
            let unit = min(canvas.width, canvas.height) / 20
            func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: (x - 7) * unit, y: (y - 6) * unit) }
            var lower = Path()
            lower.move(to: point(12, 14))
            lower.addLine(to: point(20, 14))
            lower.addQuadCurve(to: point(22, 16), control: point(22, 14))
            lower.addQuadCurve(to: point(15.6, 22), control: point(22, 22))
            lower.addLine(to: point(12, 22))
            lower.closeSubpath()
            context.fill(lower, with: .color(Palette.signal))
            var upper = Path()
            upper.move(to: point(12, 6))
            upper.addLine(to: point(24, 6))
            upper.addQuadCurve(to: point(26, 8), control: point(26, 6))
            upper.addQuadCurve(to: point(18.4, 14), control: point(26, 14))
            upper.addLine(to: point(12, 14))
            upper.closeSubpath()
            context.fill(upper, with: .color(Palette.muted))
            let spine = Path(roundedRect: CGRect(x: unit, y: 0, width: 4 * unit, height: 20 * unit), cornerRadius: 1.4 * unit)
            context.fill(spine, with: .color(Palette.ink))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

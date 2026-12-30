import AVFoundation
import SwiftUI

/// 只认二维码的取景框。识别到的内容交给上层判断，不自动打开任何链接。
struct QRScanner: UIViewRepresentable {
    let onCode: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCode) }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer?.videoGravity = .resizeAspectFill
        view.previewLayer?.session = context.coordinator.camera.session
        context.coordinator.camera.start(delegate: context.coordinator)
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) { context.coordinator.onCode = onCode }

    static func dismantleUIView(_ view: PreviewView, coordinator: Coordinator) { coordinator.camera.stop() }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer? { layer as? AVCaptureVideoPreviewLayer }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let camera = Camera()
        var onCode: (String) -> Void
        private var last: (code: String, at: Date)?

        init(_ onCode: @escaping (String) -> Void) { self.onCode = onCode }

        // 回调队列设为主队列。
        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                            from connection: AVCaptureConnection) {
            guard let code = objects.lazy.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
            // 同一个码停在画面里时，两秒内只报一次。
            if let last, last.code == code, Date().timeIntervalSince(last.at) < 2 { return }
            last = (code, Date())
            onCode(code)
        }
    }

    /// 相机的配置和启停会阻塞线程，统一放在自己的串行队列。
    final class Camera: @unchecked Sendable {
        let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "dev.holo.folio.camera")
        private let output = AVCaptureMetadataOutput()

        func start(delegate: AVCaptureMetadataOutputObjectsDelegate) {
            output.setMetadataObjectsDelegate(delegate, queue: .main)
            queue.async { [self] in
                if session.inputs.isEmpty {
                    guard let device = AVCaptureDevice.default(for: .video),
                          let input = try? AVCaptureDeviceInput(device: device) else { return }
                    session.beginConfiguration()
                    if session.canAddInput(input) { session.addInput(input) }
                    if session.canAddOutput(output) { session.addOutput(output) }
                    if output.availableMetadataObjectTypes.contains(.qr) { output.metadataObjectTypes = [.qr] }
                    session.commitConfiguration()
                }
                session.startRunning()
            }
        }

        func stop() { queue.async { [self] in session.stopRunning() } }
    }
}

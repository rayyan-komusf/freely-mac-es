// freely-system-audio: captura el audio que suena en el Mac (o solo el de una app,
// como Zoom) con ScreenCaptureKit y lo escribe por stdout como PCM s16le, 16 kHz, mono.
// No necesita drivers como BlackHole; solo el permiso de "Grabación de pantalla y
// audio del sistema" para la terminal.
//
// Uso: freely-system-audio <bundle-id | todo>
//   freely-system-audio us.zoom.xos     -> solo el audio de Zoom
//   freely-system-audio todo            -> todo el audio del sistema

import CoreMedia
import Foundation
import ScreenCaptureKit

enum CaptureError: Error {
    case appNotRunning
    case noDisplay
}

let targetSampleRate = 16000

final class Capturer: NSObject, SCStreamOutput, SCStreamDelegate {
    let target: String
    var stream: SCStream?
    let queue = DispatchQueue(label: "freely.audio")
    var reportedFormat = false
    // macOS deja de mandar buffers cuando nada suena. Para que el detector de voz
    // vea el silencio (y sepa que la otra persona terminó de hablar), se rellena
    // con ceros. Todo se mide en el reloj del host, el mismo de los timestamps
    // de ScreenCaptureKit, así el audio real nunca se desplaza.
    var cursor: Double?          // hasta qué instante (s) ya se escribió audio
    var lastArrival: Double = 0  // cuándo llegó el último buffer real
    var silenceTimer: DispatchSourceTimer?
    let fillDelay = 0.4          // sin buffers durante esto = silencio de verdad
    let fillMargin = 0.3         // se rellena solo hasta ahora - margen

    init(target: String) {
        self.target = target
    }

    var capturedApps: Set<String> = []

    /// Filtro con las apps elegidas que estén abiertas ahora mismo. Varias apps van
    /// separadas por comas; se incluyen sus procesos auxiliares (p. ej. "us.zoom.xos.helper").
    func makeFilter() async throws -> (SCContentFilter, Set<String>) {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else { throw CaptureError.noDisplay }
        if target == "todo" {
            return (SCContentFilter(display: display, excludingApplications: [], exceptingWindows: []), [])
        }
        let ids = target.split(separator: ",").map { String($0) }
        let apps = content.applications.filter { app in
            ids.contains { app.bundleIdentifier == $0 || app.bundleIdentifier.hasPrefix($0 + ".") }
        }
        if apps.isEmpty { throw CaptureError.appNotRunning }
        let names = Set(apps.map { $0.bundleIdentifier })
        return (SCContentFilter(display: display, including: apps, exceptingWindows: []), names)
    }

    /// Cada 5 s revisa si se abrió o cerró alguna de las apps (p. ej. abres Discord
    /// después de arrancar Freely) y actualiza el filtro sin cortar la captura.
    func watchApps() {
        guard target != "todo" else { return }
        Task {
            while true {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard let stream = self.stream,
                      let (filter, names) = try? await self.makeFilter(),
                      names != self.capturedApps
                else { continue }
                do {
                    try await stream.updateContentFilter(filter)
                    self.capturedApps = names
                    fputs("[system-audio] apps: \(names.sorted().joined(separator: ", "))\n", stderr)
                } catch {
                    fputs("[system-audio] no pude actualizar las apps: \(error.localizedDescription)\n", stderr)
                }
            }
        }
    }

    func start() async throws {
        let (filter, names) = try await makeFilter()
        capturedApps = names

        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.sampleRate = targetSampleRate
        config.channelCount = 1
        config.excludesCurrentProcessAudio = true
        // El video no se usa: lo mínimo posible.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        self.stream = stream
        startSilenceFiller()
        watchApps()
    }

    func hostNow() -> Double {
        CMClockGetTime(CMClockGetHostTimeClock()).seconds
    }

    func write(_ pcm: ArraySlice<Int16>) {
        guard !pcm.isEmpty else { return }
        pcm.withUnsafeBytes { FileHandle.standardOutput.write(Data($0)) }
    }

    func writeSilence(seconds: Double) {
        let count = Int(seconds * Double(targetSampleRate))
        if count > 0 { write([Int16](repeating: 0, count: count)[...]) }
    }

    /// Escribe un buffer real en su sitio: rellena el hueco previo con ceros o
    /// recorta lo que ya se cubrió con silencio.
    func writeAudio(_ pcm: [Int16], at pts: Double) {
        lastArrival = hostNow()
        let start = cursor ?? pts
        let gap = pts - start
        var slice = pcm[...]
        if gap > 0.03 {
            writeSilence(seconds: gap)
        } else if gap < -0.03 {
            slice = pcm.dropFirst(min(pcm.count, Int(-gap * Double(targetSampleRate))))
        }
        write(slice)
        cursor = max(start, pts + Double(pcm.count) / Double(targetSampleRate))
    }

    func startSilenceFiller() {
        cursor = hostNow()
        lastArrival = hostNow()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
        timer.setEventHandler { [weak self] in
            guard let self, let cursor = self.cursor else { return }
            let now = self.hostNow()
            guard now - self.lastArrival > self.fillDelay else { return }
            let target = now - self.fillMargin
            if target > cursor {
                self.writeSilence(seconds: target - cursor)
                self.cursor = target
            }
        }
        timer.resume()
        silenceTimer = timer
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid,
              let desc = sampleBuffer.formatDescription,
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(desc)
        else { return }
        let asbd = asbdPtr.pointee

        if !reportedFormat {
            reportedFormat = true
            if Int(asbd.mSampleRate) != targetSampleRate {
                fputs("[system-audio] aviso: llega a \(Int(asbd.mSampleRate)) Hz\n", stderr)
            }
        }

        let isFloat = asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0
        let nonInterleaved = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
        let channels = max(1, Int(asbd.mChannelsPerFrame))

        try? sampleBuffer.withAudioBufferList { abl, _ in
            var mono: [Float] = []
            if nonInterleaved {
                // Un buffer por canal: se promedian.
                var used = 0
                for buffer in abl {
                    guard let data = buffer.mData else { continue }
                    let count = Int(buffer.mDataByteSize) / (isFloat ? 4 : 2)
                    if mono.isEmpty { mono = [Float](repeating: 0, count: count) }
                    let n = min(count, mono.count)
                    if isFloat {
                        let samples = data.bindMemory(to: Float.self, capacity: count)
                        for i in 0..<n { mono[i] += samples[i] }
                    } else {
                        let samples = data.bindMemory(to: Int16.self, capacity: count)
                        for i in 0..<n { mono[i] += Float(samples[i]) / 32768 }
                    }
                    used += 1
                }
                if used > 1 {
                    for i in 0..<mono.count { mono[i] /= Float(used) }
                }
            } else if let buffer = abl.first, let data = buffer.mData {
                // Intercalado: L R L R… se promedia por frame.
                let total = Int(buffer.mDataByteSize) / (isFloat ? 4 : 2)
                let frames = total / channels
                mono = [Float](repeating: 0, count: frames)
                for f in 0..<frames {
                    var sum: Float = 0
                    for c in 0..<channels {
                        let i = f * channels + c
                        sum += isFloat
                            ? data.load(fromByteOffset: i * 4, as: Float.self)
                            : Float(data.load(fromByteOffset: i * 2, as: Int16.self)) / 32768
                    }
                    mono[f] = sum / Float(channels)
                }
            }
            guard !mono.isEmpty else { return }

            var pcm = [Int16](repeating: 0, count: mono.count)
            for i in 0..<mono.count {
                pcm[i] = Int16(max(-1, min(1, mono[i])) * 32767)
            }
            self.writeAudio(pcm, at: sampleBuffer.presentationTimeStamp.seconds)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fputs("[system-audio] la captura se detuvo: \(error.localizedDescription)\n", stderr)
        exit(2)
    }
}

let target = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "todo"
let capturer = Capturer(target: target)
signal(SIGPIPE, SIG_IGN)

Task {
    var warned = false
    while true {
        do {
            try await capturer.start()
            let what = target == "todo" ? "todo el audio del Mac" : capturer.capturedApps.sorted().joined(separator: ", ")
            fputs("[system-audio] escuchando \(what)\n", stderr)
            return
        } catch CaptureError.appNotRunning {
            if !warned {
                fputs("[system-audio] \(target) no está abierto; lo espero…\n", stderr)
                warned = true
            }
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        } catch {
            fputs("[system-audio] sin permiso o error: \(error.localizedDescription)\n", stderr)
            fputs("[system-audio] Activa tu terminal en Configuración > Privacidad y seguridad > Grabación de pantalla y audio del sistema.\n", stderr)
            exit(3)
        }
    }
}

dispatchMain()

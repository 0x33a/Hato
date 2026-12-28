import { Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";

interface AudioRecorderButtonProps {
  disabled?: boolean;
  onRecorded: (file: File) => void;
  onError: (message: string) => void;
}

function pickSupportedAudioMime(): { mimeType: string; ext: string } {
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: "audio/webm;codecs=opus", ext: "webm" },
    { mimeType: "audio/webm", ext: "webm" },
    { mimeType: "audio/mp4", ext: "m4a" },
    { mimeType: "audio/ogg;codecs=opus", ext: "ogg" },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: "", ext: "webm" };
}

export function AudioRecorderButton({ disabled, onRecorded, onError }: AudioRecorderButtonProps) {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const unmountedRef = useRef(false);
  const startingRef = useRef(false);

  const supported =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);

  useEffect(() => {
    if (!recording) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        rec.stop();
      }
      streamRef.current?.getTracks().forEach((t) => {
        t.stop();
      });
    };
  }, []);

  if (!supported) return null;

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    }
    setRecording(false);
  };

  const startRecording = async () => {
    if (startingRef.current || recording) return;
    startingRef.current = true;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (unmountedRef.current) {
        stream.getTracks().forEach((t) => {
          t.stop();
        });
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      const { mimeType, ext } = pickSupportedAudioMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = recorder;

      const capturedStream = stream;
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        capturedStream.getTracks().forEach((t) => {
          t.stop();
        });
        streamRef.current = null;
        recorderRef.current = null;
        const blobType = mimeType || recorder.mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: blobType });
        chunksRef.current = [];
        if (!unmountedRef.current && blob.size > 0) {
          onRecorded(new File([blob], `voice_${Date.now()}.${ext}`, { type: blobType }));
        }
      };
      recorder.start();
      setRecording(true);
    } catch {
      stream?.getTracks().forEach((t) => {
        t.stop();
      });
      streamRef.current = null;
      recorderRef.current = null;
      if (!unmountedRef.current) {
        onError("无法访问麦克风，请检查系统权限");
      }
    } finally {
      startingRef.current = false;
    }
  };

  const formatted = `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, "0")}`;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => (recording ? stopRecording() : void startRecording())}
      aria-label={recording ? "停止录音" : "录制语音"}
      title={recording ? "点击停止并添加语音" : "录制语音"}
      className={`flex h-8 shrink-0 items-center justify-center gap-1 rounded-full px-2 text-xs transition ${
        recording
          ? "bg-[var(--danger-soft)] text-[var(--danger)]"
          : "w-8 px-0 text-[var(--text-secondary)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
      }`}
    >
      {recording ? (
        <>
          <Square className="size-3 fill-current" />
          <span className="font-mono text-[11px]">{formatted}</span>
        </>
      ) : (
        <Mic className="size-4" strokeWidth={1.7} />
      )}
    </button>
  );
}

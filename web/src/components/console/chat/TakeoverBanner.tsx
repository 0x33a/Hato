import {
  Compass,
} from "lucide-react";
import {
  Alert,
  AlertAction,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import {
  Button,
} from "@/components/motion/button";

interface TakeoverBannerProps {
  streaming: boolean;
  onOpenBrowserPanel: () => void;
  sendMessage: (rawText: string) => Promise<void>;
}

export function TakeoverBanner({ streaming, onOpenBrowserPanel, sendMessage }: TakeoverBannerProps) {
  return (
    <div className="shrink-0 border-b border-amber-500/25 bg-amber-500/5 px-3 py-2 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <Alert variant="warning" open className="border-0 bg-transparent p-0">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>浏览器等待手动操作</AlertTitle>
            <AlertDescription>
              请在远程浏览器中点击「接管操作」完成登录、验证码或确认，完成后即可继续任务。
            </AlertDescription>
            <AlertAction>
              <Button type="button" size="sm" onClick={onOpenBrowserPanel}>
                <Compass className="size-3.5" />
                前往浏览器
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={streaming}
                onClick={() => void sendMessage("我已操作完成，继续")}
              >
                继续任务
              </Button>
            </AlertAction>
          </AlertContent>
        </Alert>
      </div>
    </div>
  );
}

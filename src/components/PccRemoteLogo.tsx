import { memo, type ImgHTMLAttributes } from "react";
import pccRemoteLogoUrl from "@/assets/pcc-remote-logo.png";
import { cn } from "@/lib/utils";

interface PccRemoteLogoProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "width" | "height"> {
  size?: number;
}

/** Official PCC Remote badge logo rendered across ACP Agents, session switcher, and sidebar. */
export const PccRemoteLogo = memo(function PccRemoteLogo({
  size = 16,
  className,
  alt = "",
  ...props
}: PccRemoteLogoProps) {
  return (
    <img
      {...props}
      src={pccRemoteLogoUrl}
      alt={alt}
      width={size}
      height={size}
      draggable={false}
      data-pcc-remote-logo="badge"
      className={cn("shrink-0 select-none object-contain", className)}
    />
  );
});

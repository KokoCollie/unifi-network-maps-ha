const TOAST_STYLES: Record<"success" | "info" | "error", string> = {
  success: "rgba(34, 197, 94, 0.9)",
  info: "rgba(59, 130, 246, 0.9)",
  error: "rgba(239, 68, 68, 0.9)",
};

export function showToast(
  message: string,
  variant: keyof typeof TOAST_STYLES,
  viewport: Element | null = null,
) {
  if (viewport) viewport.querySelector(":scope > .unm-refresh-toast")?.remove();
  const feedback = document.createElement("div");
  if (viewport) {
    feedback.className = "unm-refresh-toast";
    feedback.setAttribute("role", variant === "error" ? "alert" : "status");
  }
  feedback.textContent = message;
  feedback.style.cssText = toastStyle(variant, viewport);
  (viewport || document.body).appendChild(feedback);
  if (viewport) animateRefreshToast(feedback);
  setTimeout(() => feedback.remove(), 2000);
}
function toastStyle(variant: keyof typeof TOAST_STYLES, viewport: Element | null) {
  return `
    position: ${viewport ? "absolute" : "fixed"};
    ${viewport ? "top: 12px; pointer-events: none; max-width: calc(100% - 24px); box-sizing: border-box; text-align: center;" : "bottom: 20px;"}
    left: 50%;
    transform: translateX(-50%);
    background: ${TOAST_STYLES[variant]};
    color: white;
    padding: 10px 20px;
    border-radius: 8px;
    font-size: 14px;
    z-index: 1002;
    ${viewport ? "" : "animation: fadeInOut 2s ease forwards;"}
  `;
}
function animateRefreshToast(feedback: HTMLElement) {
  if (
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    typeof feedback.animate === "function"
  ) {
    // WAAPI avoids relying on a document-level keyframe inside a HA shadow root.
    feedback.animate(
      [
        { opacity: 0, offset: 0 },
        { opacity: 1, offset: 0.15 },
        { opacity: 1, offset: 0.85 },
        { opacity: 0, offset: 1 },
      ],
      { duration: 2000, easing: "linear", fill: "both" },
    );
  }
}

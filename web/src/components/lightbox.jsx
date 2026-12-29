// Full-screen viewer for a chat image (or video): tap anywhere, the X, or Esc
// closes it. Rendered at the chat page root so `position: fixed` is relative to
// the viewport and nothing inside a message bubble can clip it.
import { useEffect } from "preact/hooks";

export function Lightbox({ item, onClose }) {
  useEffect(() => {
    if (!item) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    // Stop the page behind from scrolling while the viewer is open.
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [item, onClose]);

  if (!item) return null;

  // Interactions inside the media must not close the viewer (video controls,
  // tapping the picture to inspect it).
  const keepOpen = (e) => e.stopPropagation();

  return (
    <div
      class="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={item.alt || "Media"}
      onClick={onClose}
    >
      <button class="lightbox-close" type="button" aria-label="Close" onClick={onClose}>
        ×
      </button>
      {item.kind === "video" ? (
        <video
          class="lightbox-media"
          src={item.src}
          controls
          autoplay
          playsinline
          onClick={keepOpen}
        />
      ) : (
        <img class="lightbox-media" src={item.src} alt={item.alt || ""} onClick={keepOpen} />
      )}
    </div>
  );
}

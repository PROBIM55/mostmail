import type { AttachmentMeta } from "../../../ipc/types";
import { fileKind } from "../../../lib/fileKind";
import { useAttachmentPreview } from "../../../queries/hooks";
import { FileBadge } from "./common";

/** A thumbnail may reuse an opened preview but never starts a download. */
export function AttachmentThumb({ attachment, size }: { attachment: AttachmentMeta; size: number }) {
  const kind = fileKind(attachment.filename, attachment.mimeType);
  const { data } = useAttachmentPreview(attachment.id, false);
  if (kind.family === "image" && data?.kind === "image") {
    return (
      <span
        className="co-checker block shrink-0 overflow-hidden rounded-lg"
        style={{ width: size, height: size, boxShadow: "inset 0 0 0 1px var(--hairline)" }}
      >
        <img src={data.dataUri} alt="" draggable={false} className="h-full w-full object-cover" />
      </span>
    );
  }
  return <FileBadge kind={kind} size={size} />;
}

import { useInView } from "motion/react";
import {
  useRef,
  useState,
  type ComponentPropsWithRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import { PuzzleIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Badge } from "../../shared/design-system/ui/Badge";
import { ChoiceRow } from "../../shared/design-system/ui/ChoiceRow";
import { bundledMediaUrl, listingImageUrl } from "./media-url";
import { pluginMediaImages, type PluginMediaSource } from "./PluginMedia";
import { PluginRowPreview } from "./PluginRowPreview";
import styles from "./PluginListingRow.module.css";

export function PluginListingIcon({
  logo: source,
  fallback,
}: {
  logo?: string | undefined;
  fallback?: ReactNode;
}) {
  const logo = listingImageUrl(source);
  return (
    <span className={styles.icon} aria-hidden="true">
      {fallback ?? <PuzzleIcon size={20} />}
      {logo && (
        <img
          key={logo}
          src={logo}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

// Only request a video frame for visible rows that have no usable poster.
function VideoStill({ src, onError }: { src: string; onError: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const visible = useInView(ref);
  return (
    <video
      ref={ref}
      src={visible ? src : undefined}
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={(event) => {
        event.currentTarget.currentTime = 0.1;
      }}
      onError={onError}
    />
  );
}

function RowPreview({
  media,
  fallback,
}: {
  media: PluginMediaSource;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const fail = (url: string) => setFailed((previous) => [...previous, url]);
  const demo = bundledMediaUrl(media.demo);
  const artwork = listingImageUrl(media.artwork);
  const poster = artwork && !failed.includes(artwork) ? artwork : undefined;
  const still = demo && !poster && !failed.includes(demo) ? demo : undefined;
  const images = pluginMediaImages(media)
    .filter((url) => !failed.includes(url))
    .slice(0, still ? 2 : 3);
  if (!still && !images.length) return fallback;
  return (
    <span className={styles.preview} aria-hidden="true">
      {still && <VideoStill src={still} onError={() => fail(still)} />}
      {images.map((url) => (
        <img
          key={url}
          src={url}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => fail(url)}
        />
      ))}
    </span>
  );
}

function PluginRowContent({
  title,
  titleAccessory,
  subtitle,
  metadata,
  icon,
  media,
  previewMedia,
  trailing,
}: {
  title: ReactNode;
  titleAccessory?: ReactNode;
  subtitle?: string | undefined;
  metadata?: readonly string[] | undefined;
  icon: ReactNode;
  media?: PluginMediaSource | undefined;
  previewMedia?: PluginMediaSource | undefined;
  trailing?: ReactNode;
}) {
  const leading = (
    <span className={styles.leading}>
      {media ? <RowPreview media={media} fallback={icon} /> : icon}
    </span>
  );
  return (
    <ChoiceRow
      responsive
      leading={
        previewMedia &&
        (bundledMediaUrl(previewMedia.demo) ||
          pluginMediaImages(previewMedia).length) ? (
          <PluginRowPreview media={previewMedia} trigger={leading} />
        ) : (
          leading
        )
      }
      label={
        <span className={`${styles.title} text-label-sm font-bold`}>
          <span>{title}</span>
          {titleAccessory}
        </span>
      }
      description={
        (subtitle || !!metadata?.length) && (
          <span>
            {subtitle && (
              <span className="block w-fit max-w-full truncate">
                {subtitle}
              </span>
            )}
            {!!metadata?.length && (
              <span className="flex w-fit flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-caption text-metadata">
                {metadata.map((value) => (
                  <span key={value}>{value}</span>
                ))}
              </span>
            )}
          </span>
        )
      }
      trailing={trailing}
    />
  );
}

export function pluginRowAction(
  label: "Install" | "Update" | "Manage",
  name: string,
  onClick: (event: MouseEvent<HTMLButtonElement>) => void,
  disabled = false,
) {
  return (hovered: boolean) => (
    <Button
      size="sm"
      variant={label === "Install" || hovered ? "prominent" : "subtle"}
      aria-label={`${label} ${name}`}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

export function PluginListingRow({
  title,
  titleAccessory,
  buttonProps,
  subtitle,
  logo,
  media,
  previewMedia = media,
  fallbackIcon,
  label,
  description,
  marketplace,
  metadata,
  trailing,
  action,
  onOpen,
}: {
  title: ReactNode;
  titleAccessory?: ReactNode;
  buttonProps?: Pick<
    ComponentPropsWithRef<"button">,
    "ref" | "aria-controls" | "aria-expanded" | "aria-description"
  > & {
    "data-plugin-id"?: string;
    "data-enabled"?: boolean;
  };
  subtitle?: string | undefined;
  logo?: string | undefined;
  previewMedia?: PluginMediaSource | undefined;
  media?: PluginMediaSource | undefined;
  fallbackIcon?: ReactNode;
  label: string;
  description?: string | undefined;
  marketplace?: string | undefined;
  metadata?: readonly string[] | undefined;
  trailing?: ReactNode;
  action?: ReactNode | ((hovered: boolean) => ReactNode);
  onOpen(event: MouseEvent<HTMLButtonElement>): void;
}) {
  const [hovered, setHovered] = useState(false);
  const control = typeof action === "function" ? action(hovered) : action;
  return (
    <article
      className={styles.row}
      onPointerEnter={(event) => {
        if (typeof action === "function" && event.pointerType === "mouse")
          setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onPointerCancel={() => setHovered(false)}
    >
      <button
        type="button"
        className={styles.open}
        aria-label={label}
        aria-description={
          [description || subtitle, ...(metadata ?? []), marketplace]
            .filter(Boolean)
            .join(". ") || undefined
        }
        {...buttonProps}
        onClick={onOpen}
      >
        <PluginRowContent
          title={title}
          titleAccessory={
            titleAccessory ?? (marketplace && <Badge>{marketplace}</Badge>)
          }
          subtitle={subtitle}
          metadata={metadata}
          previewMedia={previewMedia}
          media={logo ? undefined : media}
          icon={<PluginListingIcon logo={logo} fallback={fallbackIcon} />}
          trailing={trailing}
        />
      </button>
      {control && <div className={styles.action}>{control}</div>}
    </article>
  );
}

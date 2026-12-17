import { LayoutGroup, useReducedMotion } from "motion/react";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type RefObject,
} from "react";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import {
  PluginMedia,
  pluginMediaImages,
  type PluginMediaSource,
} from "./PluginMedia";
import styles from "./PluginListingRow.module.css";

const PreviewGroup = createContext<{
  warm: boolean;
  setWarm: (warm: boolean) => void;
  container: RefObject<HTMLDivElement | null>;
} | null>(null);

export function PluginRowPreviewGroup(props: ComponentPropsWithoutRef<"div">) {
  const [warm, setWarm] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  return (
    <PreviewGroup.Provider value={{ warm, setWarm, container }}>
      <LayoutGroup>
        <div {...props} ref={container} onPointerLeave={() => setWarm(false)} />
      </LayoutGroup>
    </PreviewGroup.Provider>
  );
}

export function PluginRowPreview({
  media,
  trigger,
}: {
  media: PluginMediaSource;
  trigger: ReactElement;
}) {
  const [width, setWidth] = useState(0);
  const group = useContext(PreviewGroup);
  const reduced = useReducedMotion();
  // WebKit can keep the trigger hovered after the preview loses its gutter.
  useEffect(() => {
    if (!width) return;
    const close = () => setWidth(0);
    window.addEventListener("resize", close);
    return () => window.removeEventListener("resize", close);
  }, [width]);
  return (
    <PreviewCard
      trigger={trigger}
      tone="media"
      open={width > 0}
      warm={group?.warm ?? false}
      onOpenChange={(next, details) => {
        // Fit the preview beside the list so it won't flip over the row text.
        const bounds =
          next && group?.container.current?.getBoundingClientRect();
        const available = bounds ? bounds.left - 24 : 360;
        if (bounds && (bounds.width < 720 || available < 200))
          return details.cancel();
        if (next || details.reason === "escape-key")
          group?.setWarm(next && details.reason === "trigger-hover");
        setWidth(next ? Math.min(360, available) : 0);
      }}
      side="left"
      align="center"
    >
      {width > 0 && (
        <div className={styles.largePreview} style={{ width }}>
          <PluginMedia
            images={pluginMediaImages(media)}
            video={media.demo}
            playing={!reduced}
          />
        </div>
      )}
    </PreviewCard>
  );
}

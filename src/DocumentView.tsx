import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { DocumentController, type DocumentStatus, maxZoom, zoomSteps } from "./view/document-controller.ts";

/**
 * The document area (WEB-002): the engine's pages drawn on canvases by the tile compositor, a scroller above them that provides native
 * scrolling, and inside it the accessibility mirror with the input bridge. The canvases are hidden from assistive technology, which reads
 * the mirror instead. React renders this frame once; DocumentController does the rest imperatively, so scrolling never re-renders React.
 */
export function DocumentView() {
  const scroller = useRef<HTMLElement>(null);
  const extent = useRef<HTMLDivElement>(null);
  const tiles = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const offer = useRef<HTMLButtonElement>(null);
  const edit = useRef<HTMLFieldSetElement>(null);
  const controller = useRef<DocumentController | null>(null);
  const [status, setStatus] = useState<DocumentStatus | null>(null);

  useEffect(() => {
    if (!scroller.current || !extent.current || !tiles.current || !overlay.current || !mirror.current) return;
    const created = new DocumentController(
      {
        scroller: scroller.current,
        extent: extent.current,
        tiles: tiles.current,
        overlay: overlay.current,
        mirror: mirror.current,
        offer,
        edit,
      },
      setStatus,
    );
    controller.current = created;
    setStatus(created.status);
    void created.start();
    return () => {
      created.destroy();
      controller.current = null;
    };
  }, []);

  const zoom = status?.zoom ?? 1;
  return (
    <div className="document-view" data-engine-state={status?.engine ?? "starting"} data-input-bridge={status?.bridge}>
      <div className="document-toolbar" role="toolbar" aria-label="Document tools">
        {/* Cut, Copy and Paste: the session manifest's commands that the shell carries out through the browser's clipboard (spec §14.3,
            §14.5), with the manifest's labels. The ribbon that ADR-0019 generates from the manifest replaces this group. While the
            engine restarts the commands go, and keyboard focus on one of them first moves to the "Pages" region (DocumentController). */}
        {status !== null && status.commands.length > 0 ? (
          <fieldset ref={edit} className="document-toolbar__group" aria-label="Edit">
            {status.commands.map((command) => (
              <Button
                key={command.id}
                className="tool-button"
                onPress={() => controller.current?.clipboardCommand(command.action)}
              >
                {command.label}
              </Button>
            ))}
          </fieldset>
        ) : null}
        <Button className="tool-button" onPress={() => controller.current?.zoomOut()} isDisabled={zoom <= zoomSteps[0]}>
          Zoom out
        </Button>
        <output className="zoom-level" aria-label="Zoom">
          {Math.round(zoom * 100)}%
        </output>
        <Button className="tool-button" onPress={() => controller.current?.zoomIn()} isDisabled={zoom >= maxZoom}>
          Zoom in
        </Button>
        {/* A live region: screen readers announce each new message, such as the engine's restarts (spec §12.1), wherever focus is. */}
        <p className="document-status" role="status">
          {status?.message ?? ""}
        </p>
        {/* The offer goes when the user takes it and at the stop; if this button has keyboard focus then, the controller first moves focus
            to the "Pages" region, before React removes the button (spec §12.1, point 3). */}
        {status?.offer ? (
          <Button ref={offer} className="tool-button" onPress={() => controller.current?.reopen()}>
            {status.offer === "reopen" ? "Reopen the document" : "Open the document"}
          </Button>
        ) : null}
        {/* The update prompt (spec §14.1 item 3): the browser holds files of two deployments of the app, which a reload replaces. */}
        {status?.reload ? (
          <Button className="tool-button" onPress={() => window.location.reload()}>
            Reload the page
          </Button>
        ) : null}
      </div>
      <div className="document-stage">
        {/* The pixels are for eyes only; assistive technology reads the accessibility mirror inside the scroller. */}
        <div className="document-canvases" aria-hidden="true">
          <canvas className="document-tiles" ref={tiles} data-testid="document-tiles" />
          <canvas className="document-overlay" ref={overlay} />
        </div>
        <section
          className="document-scroller"
          ref={scroller}
          data-testid="document-scroller"
          aria-label="Pages"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the pages (WCAG 2.1.1); Firefox makes scrollers focusable anyway, this does it in every browser.
          tabIndex={0}
        >
          <div className="document-extent" ref={extent}>
            <div className="a11y-mirror" ref={mirror} data-testid="a11y-mirror" />
          </div>
        </section>
      </div>
    </div>
  );
}

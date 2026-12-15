import { expect, test } from "vitest";
import { fitDiagramToViewport, panDiagram, zoomDiagramAtPoint } from "../src/components/diagram-viewport.ts";

test("fit centers an offset diagram and keeps very long flows visible", () => {
  const bounds = {
    diagramX: 50,
    diagramY: -25,
    diagramWidth: 400,
    diagramHeight: 5000,
    viewportWidth: 960,
    viewportHeight: 564,
  };
  const fit = fitDiagramToViewport(bounds);
  expect(fit.scale).toBeCloseTo(0.1);
  expect(fit.translateX + 250 * fit.scale).toBeCloseTo(480);
  expect(fit.translateY - 25 * fit.scale).toBeCloseTo(32);
  const reset = fitDiagramToViewport({ ...bounds, mode: "reset" });
  expect(reset).toEqual({ scale: 1, translateX: 230, translateY: -2193 });
  const zoom = zoomDiagramAtPoint(fit, { x: 480, y: 32 }, 0.12);
  expect(zoom.scale).toBeCloseTo(0.12);
  expect(zoom.translateX + 250 * zoom.scale).toBeCloseTo(480);
  expect(zoom.translateY - 25 * zoom.scale).toBeCloseTo(32);
});
test("panning and bounded manual zoom keep the pointer on the same diagram point", () => {
  const start = panDiagram({ scale: 1, translateX: 0, translateY: 0 }, { x: 30, y: -50 });
  const point = { x: 50, y: 30 };
  expect(zoomDiagramAtPoint(start, point, 8)).toEqual({ scale: 4, translateX: -30, translateY: -290 });
  expect(zoomDiagramAtPoint(start, point, 0.01)).toEqual({ scale: 0.25, translateX: 45, translateY: 10 });
});

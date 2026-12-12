---
name: zpi-visualize
description: Create interactive charts, diagrams, simulations, calculators, and interface previews directly in a ZPI conversation.
---

# Visualize

Use the smallest interactive view that helps the user explore a relationship, inspect data, or try a control. Use Mermaid for static labeled nodes and edges and Markdown tables for exact lookups.

1. After checking the facts, write the fragment directly in `show_widget.widget_code` so the user sees it being generated. Give each independent card its own call and short `title`. A temporary HTML file delays the first preview.
2. Start the fragment with a usable default view in literal markup: a labeled input and its result, two connected nodes, or an SVG path with labeled values. Use the shared layout classes immediately. Put any additional scoped stylesheet after that first visible group, then append scripts last.
3. Scope selectors to a unique root. Show one selected view and embed its data. Scripts take over once the card is saved. Finish with any additional information the user needs.

## Runtime styles

### Color

- In each color pair, the base token is a surface and its `-foreground` token is the content on that surface. `--muted` is a surface fill; use `--muted-foreground` for secondary text.
- Make every fill, stroke, text, border, shadow, chart, and canvas color theme-aware. Never hardcode light or dark palettes such as white panels, off-white backgrounds, black text, slate strokes, or Tailwind color literals.
- Keep text readable against its actual background. Muted or secondary colors must retain clear contrast; never use `.text-muted` inside `.card` or another filled container unless its background preserves that contrast.
- Available theme variables include `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--border`, `--input`, `--ring`, `--blue`, `--orange`, `--green`, `--red`, `--purple`, and `--yellow`. Use `currentColor` inside SVG.
- Never add decorative borders, outlines, or strokes to progress tracks, meters, bars, stacked segments, or other filled quantitative marks. Use a subtle neutral or translucent track and distinguish marks with fill, contrast, spacing, or opacity.
- Use `--viz-series-1` for one measure or active state. Use `--viz-series-2` through `--viz-series-6` only for important persistent category, series, or status identity; never give every peer a different color by default.
  - For categorical tiles or nodes, prefer a soft low-opacity series fill with a neutral or transparent border; never color every outline.
  - Keep mappings stable and pair color with labels, shapes, or line styles.
  - Secondary series colors are theme-derived; never assume hues or use them decoratively.
- When color encodes a category or series, apply it consistently to the corresponding visual marks—not just the legend—and keep large-area fills subtle.
- Use series colors only for chart lines, marks, and legend swatches. Keep values, axis text, and direct labels in `--foreground` or `--muted-foreground`.
- Keep chart grids and inactive structure thin and neutral. Use 1-2px neutral structural paths; never thicken, dash, or double-stroke the whole structure.
- Use `.btn-primary` for high-emphasis actions; its neutral fill is supplied by the utility. Use `--primary` and `--primary-foreground` for filled selected, active, or pressed controls. Reserve `--accent` and `--accent-foreground` for subtle interactive surfaces and soft highlights. Ordinary `.btn` controls use the primary pairing when selected. A selected `.viz-tile` keeps its category fill and gains a contrasting ring. Navigation pills keep a neutral selection.

### Typography

- Scale type with `--font-size-base`. Use normal text by default and `.text-small` only for secondary annotations; at the default scale these are 14px and 12px. Never make supporting text smaller than 11px.
- `h1`, `h2`, and `h3` are available; use one concise visible heading for a self-contained chart or graph, with short panel headings only when needed. Do not restate the prompt or add a redundant title to other visualizations.
- Use only weights `400` and `500`. Never set custom font sizes or line heights.
- Use `.tabular-nums` on changing or aligned numbers. Avoid it for editorial or decorative numerals.

## Composition

### Interactive explainer or simulation

- Give the selected view the available space. Show details for the selected item near the visual.
- Use the shared `.btn`, `.form-control`, `.form-select`, and `.form-range` styles for controls. Scope fragment CSS to layout and content-specific graphics. The tool title labels the frame for accessibility. Include a visible heading in the fragment when readers need it.
- For a small converter or bill splitter, use a left-aligned `<section class="card" style="max-inline-size:28rem">`. Put labeled inputs in a `.viz-grid` and the live result just below. This gives short numbers a comfortable line length and stacks the fields on narrow screens. Use the available width for diagrams and charts.
- Crop empty space and fit the available inline width. For step-throughs, add only requested step controls and update one current visual; never add parameter controls, formulas, metric cards, or side-by-side steps unless asked.

- For switchable views, show one selected panel from the first HTML chunk. Use native `hidden` on the other panels and toggle it when the selection changes.
- In a module or process diagram, emit the first node, its connector, and its neighbor together near the start. Use an inline arrow between HTML nodes or an SVG line with initial coordinates. Scripts can refine the layout after saving.
- Use `.btn.viz-tile` for nodes with wrapping labels, center arrows in the gaps, and reflow the chain vertically when its labels no longer fit. Set `aria-pressed` on the selected node. Keep view selector buttons content-width.

### Four-function calculator

- Use the shared keypad layout below. The display and keys share one compact width. The editable expression sits above a larger right-aligned result. Give both accessible names, keep a value visible from the initial markup, and use the display itself for feedback. The runtime supplies spacing, type sizes, focus styles, and light/dark colors.

```html
<section id="…" class="viz-calculator" aria-label="Calculator">
  <div class="viz-calculator-display">
    <input class="form-control" aria-label="Expression" placeholder="0">
    <output aria-label="Result" aria-live="polite">0</output>
  </div>
  <div class="viz-calculator-keys">
    <!-- Author all four columns of native buttons here, including the first row. -->
  </div>
</section>
```

- Localize labels. The keypad already has a card surface. Keep the result on one line, use scientific notation for extreme values, and retain full precision for subsequent calculations. Use `.btn.btn-block` for digits, add `.btn-secondary` for operators and `.btn-primary` for equals. Keep any keyboard hint in one place. Use this layout for keypads; a loan or compound-interest calculator with sliders needs a different layout.

### Graphs and plots

- Use D3 for data-rich Cartesian or statistical plots and handwritten SVG for simple, directly labeled values. Keep diagrams, simulations, and maps under their existing guidance. Load the bundled version on demand with `<script src="zpi-widget://runtime/d3-7.9.0.min.js"></script>` before using `d3`.
- Render the figure directly on the conversation surface. For a single curve, put the initial path and its endpoint value in the first SVG. Controls can update that same path after saving. Use `.viz-stat-value` for a prominent result and `.viz-controls` for sliders.
- Give the figure a concise visible title. Render each Cartesian subplot in its own responsive SVG with a matching `viewBox`, a thin frame, and visible `text.axis-title[data-axis="x"]` and `text.axis-title[data-axis="y"]` showing quantities and units.
- Set each SVG `viewBox` from its own container's measured width, redraw with `ResizeObserver`, and reserve at least 64px for the y axis. Never scale down a fixed-width `viewBox`.
- Derive domains from the observations, uncertainty, and references. For a zero-based amount axis, use `d3.scaleLinear().domain([0, max]).nice(5)` and draw the ticks returned by the scale. Let the tick count vary so moving a slider one step keeps nearby values at a comparable scale. Inset ranges for marker radii and keep paths inside the plot frame.
- After every draw, measure tick, axis, and value-label bounds together. Leave 4px between labels, anchor edge labels inward, and remove optional annotations first. At 360px, show at most four x ticks and stack panels.
- Prefer `--viz-series-1` through `--viz-series-6` for chart series; use `--foreground` and `--border` for neutrals, cycle the six series tokens when more are needed, and never use literal or fallback colors. Give every SVG label `fill: var(--foreground)` and `font-size: 12px`; never shrink labels below 11 screen pixels. Stack subplots when their labels no longer fit.
- Keep observations, trends, and important values visible. Use bands for dense uncertainty, whiskers for isolated estimates, and one compact, wrapping legend. For a chart with several switchable series, render one real `<button type="button" aria-pressed="true">` per series with a small swatch and neutral text; toggle its line, markers, and tooltip row together. Keep buttons transparent, borderless, and indistinguishable from inline text; never use `.btn`, pills, badges, rounded borders, or filled and selected backgrounds.
- Share one root-relative, pointer-transparent `<div class="tooltip" role="tooltip">` using `--popover` and `--popover-foreground`. In each multi-series SVG, give the full-plot overlay both `data-chart-hit` and `data-chart-hover-overlay="cross-series"`. Keep the `data-chart-hover-guide` at the exact cursor x, interpolate every visible series there, and show one aligned `data-chart-hover-marker` and tooltip row per visible series; never snap the guide to a nearby sample. Let touch users pin the same cross-series details without requiring hover.
- Find ordered observations with `d3.bisector(d => d.x).center(values, x)`; never pass an accessor to `d3.bisectCenter`.
- Give isolated marks transparent `data-chart-hit` targets at least 32 screen pixels across on fine pointers and about 44px on coarse pointers; use one nearest-point overlay for dense scatter.
- For named numeric data and one-off analyses, start with the plot. Put values and takeaways on its marks, axes, or annotations. Never add a KPI row, controls, cards, or panels unless those UI elements are explicitly requested.
- For sequences or parallel work, use aligned lanes on one time axis. Encode phase and resource in the marks; annotate totals, waits, and bottlenecks on the axis or lanes, not above the plot.
- For distributions or multi-metric comparisons, use shared-scale facets or small multiples. Render every requested dimension simultaneously; never hide one behind a toggle.

## Layout and accessibility

- Use semantic HTML, keyboard-accessible controls, and concise labels.
- Use `aria-live="polite"` for dynamic results, selections, and simulator updates. Use `role="alert"` for validation errors. Do not announce every hover or animation frame.
- Keep the top-level surface transparent and unframed, and design for an inline width of up to 736px. Support widths down to 320px. Stack side-by-side content when it no longer fits.
- At every supported width, text, controls, cards, toolbars, and dynamic content must fit without overlap or clipping. Reflow by stacking or wrapping; use `.table-responsive` only when table columns cannot fit. The host sizes the frame to its content, so avoid fixed outer widths, other horizontal overflow, internal scrolling, `position: fixed`, and viewport-height layouts.
- Size every SVG from its actual container. At narrow widths, reduce ticks, declutter annotations, and keep visible text at least 11 screen pixels; never shrink a fixed-width `viewBox`.
- Keep native tab order; never add `tabindex`.
- Use native `button`, `input`, `select`, and `textarea` elements with matching utilities; never recreate controls.
- For sources and other external destinations, use `<a href="https://…">` with the verified absolute URL and a descriptive label. ZPI opens it on user activation after the card is saved. Use `#fragment` for links within the card.
- Keep browser or utility focus styles; never override them.
- On coarse pointers, provide non-overlapping effective targets about 44px by 44px without breaking 320px layouts; visible icons and marks may stay small. Keep fine-pointer controls compact, and let shared utilities own touch sizing and at least 16px editable-field text.
- Keep essential content and actions available without hover.

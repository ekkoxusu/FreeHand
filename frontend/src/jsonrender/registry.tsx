import { defineRegistry, type BaseComponentProps } from "@json-render/react";
import { shadcnComponents } from "@json-render/shadcn";
import { jsonRenderCatalog } from "./catalog";

const ShadcnStack = shadcnComponents.Stack as any;

function Stack(ctx: any) {
  const props = ctx.props || {};
  const horizontal = props.direction === "horizontal";
  // Models often pass align start for vertical stacks to mean left text; stretch keeps grids/tables/inputs full width.
  const align = !props.align || (!horizontal && props.align === "start") ? (horizontal ? "start" : "stretch") : props.align;
  return ShadcnStack({ ...ctx, props: { ...props, align } });
}

function Metric({ props }: BaseComponentProps<{ label: string; value: string; hint?: string | null; trend?: "up" | "down" | "neutral" | null }>) {
  const trend = props.trend ?? null;
  return (
    <div data-slot="metric" className="rounded-xl border bg-card px-4 py-3.5 text-card-foreground shadow-xs">
      <div className="text-xs font-medium tracking-wide text-muted-foreground">{props.label}</div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-2xl font-semibold tracking-tight text-foreground">{props.value}</span>
        {trend === "up" ? (
          <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">▲</span>
        ) : trend === "down" ? (
          <span className="text-xs font-semibold text-red-600 dark:text-red-400">▼</span>
        ) : null}
      </div>
      {props.hint ? <div className="mt-1 text-xs text-muted-foreground">{props.hint}</div> : null}
    </div>
  );
}

export const { registry } = defineRegistry(jsonRenderCatalog, {
  components: {
    Card: shadcnComponents.Card,
    Stack,
    Grid: shadcnComponents.Grid,
    Separator: shadcnComponents.Separator,
    Heading: shadcnComponents.Heading,
    Text: shadcnComponents.Text,
    Badge: shadcnComponents.Badge,
    Alert: shadcnComponents.Alert,
    Table: shadcnComponents.Table,
    Button: shadcnComponents.Button,
    Link: shadcnComponents.Link,
    Input: shadcnComponents.Input,
    Textarea: shadcnComponents.Textarea,
    Select: shadcnComponents.Select,
    Checkbox: shadcnComponents.Checkbox,
    Radio: shadcnComponents.Radio,
    Switch: shadcnComponents.Switch,
    Slider: shadcnComponents.Slider,
    Progress: shadcnComponents.Progress,
    Tabs: shadcnComponents.Tabs,
    Accordion: shadcnComponents.Accordion,
    Collapsible: shadcnComponents.Collapsible,
    Tooltip: shadcnComponents.Tooltip,
    Popover: shadcnComponents.Popover,
    Skeleton: shadcnComponents.Skeleton,
    Spinner: shadcnComponents.Spinner,
    Metric,
  },
  actions: {
    continueConversation: async () => {},
    openUrl: async () => {},
    createBot: async () => {},
  },
});

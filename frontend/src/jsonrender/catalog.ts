import { defineCatalog, type Schema } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { shadcnComponentDefinitions } from "@json-render/shadcn/catalog";
import { z } from "zod";

export const metricDefinition = {
  props: z.object({
    label: z.string(),
    value: z.string(),
    hint: z.string().nullable(),
    trend: z.enum(["up", "down", "neutral"]).nullable(),
  }),
  slots: [] as string[],
  description: "Compact KPI metric tile: label, prominent value, optional hint and up/down trend",
  example: { label: "Monthly revenue", value: "$48.2k", hint: "+12% vs last month", trend: "up" },
};

const componentDefinitions = {
  Card: shadcnComponentDefinitions.Card,
  Stack: shadcnComponentDefinitions.Stack,
  Grid: shadcnComponentDefinitions.Grid,
  Separator: shadcnComponentDefinitions.Separator,
  Heading: shadcnComponentDefinitions.Heading,
  Text: shadcnComponentDefinitions.Text,
  Badge: shadcnComponentDefinitions.Badge,
  Alert: shadcnComponentDefinitions.Alert,
  Table: shadcnComponentDefinitions.Table,
  Button: shadcnComponentDefinitions.Button,
  Link: shadcnComponentDefinitions.Link,
  Input: shadcnComponentDefinitions.Input,
  Textarea: shadcnComponentDefinitions.Textarea,
  Select: shadcnComponentDefinitions.Select,
  Checkbox: shadcnComponentDefinitions.Checkbox,
  Radio: shadcnComponentDefinitions.Radio,
  Switch: shadcnComponentDefinitions.Switch,
  Slider: shadcnComponentDefinitions.Slider,
  Progress: shadcnComponentDefinitions.Progress,
  Tabs: shadcnComponentDefinitions.Tabs,
  Accordion: shadcnComponentDefinitions.Accordion,
  Collapsible: shadcnComponentDefinitions.Collapsible,
  Tooltip: shadcnComponentDefinitions.Tooltip,
  Popover: shadcnComponentDefinitions.Popover,
  Skeleton: shadcnComponentDefinitions.Skeleton,
  Spinner: shadcnComponentDefinitions.Spinner,
  Metric: metricDefinition,
};

export const actionDefinitions = {
  continueConversation: {
    params: z.object({ message: z.string() }),
    description: "Send `message` as the next user message in this chat",
  },
  openUrl: {
    params: z.object({ url: z.string() }),
    description: "Open an http/https URL in a new browser tab",
  },
  createBot: {
    params: z.object({
      id: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      model: z.string().optional(),
      provider: z.string().optional(),
      workspace: z.string().optional(),
      soul: z.string().optional(),
    }),
    description: "Create a new bot from a form card when the user clicks submit (id is a lowercase slug; other fields are optional). On success the card shows the result and continues the conversation",
  },
};

const STATE_ACTIONS = new Set(["setState", "pushState", "removeState", "validateForm"]);

type PromptContext = {
  catalog: { components: Record<string, { props: unknown; description?: string; slots?: string[]; events?: string[] }>; actions: Record<string, { params?: unknown; description?: string }> };
  formatZodType: (schema: unknown) => string;
};

function promptTemplate(ctx: PromptContext): string {
  const lines: string[] = [
    "Render a polished interactive UI card in the user's web chat with the render_ui tool.",
    "",
    'Arguments: { "spec": JsonRenderSpec } and optional "title": string.',
    "The spec is one complete json-render Spec object (not JSONL patches, not streamed, no markdown fences):",
    '  { "root": "key", "elements": { "key": { "type": "Component", "props": {...}, "children": ["childKey"] } }, "state"?: {...} }',
    "",
    "- Use ONLY the components and actions listed below. Every element has type, props and children (leaf elements use []).",
    "- Every key in children/slots, and root, must exist in elements. Do not leave dangling references.",
    "- Put literal data directly in props for static cards. For dynamic/repeating content put data in spec.state and use expressions: { \"$state\": \"/path\" } reads state, { \"$bindState\": \"/path\" } two-way binds an input, and element-level repeat { \"statePath\": \"/items\", \"key\": \"id\" } repeats children with { \"$item\": \"field\" } and { \"$index\": true }.",
    '- Event bindings are on the element, not in props: { "on": { "press": { "action": "continueConversation", "params": { "message": "..." } } } }. Params may use { "$state": "/path" } to resolve dynamically. Events: Button/Link press, Input submit/focus/blur, Select/Checkbox/Radio/Switch/Slider/Tabs change.',
    "- Keep it polished and easy to scan: Card as root fills the chat width (leave Card.maxWidth unset), with a clear Heading/Text hierarchy, Stack/Grid layout, Badges, Alert, Metric tiles, Table, Progress and a small set of Buttons. Avoid clutter and walls of text.",
    "- Use a card only when a visual, structured or interactive answer helps; otherwise reply in plain text. Never put secrets or credentials in a card. Call render_ui once per turn, then continue with a short text reply.",
    "",
    "Actions:",
  ];
  for (const [name, action] of Object.entries(ctx.catalog.actions)) {
    lines.push(`- ${name}${action.params ? `: ${ctx.formatZodType(action.params)}` : ""} — ${action.description || ""}`);
  }
  for (const builtIn of schema.builtInActions || []) {
    if (STATE_ACTIONS.has(builtIn.name)) lines.push(`- ${builtIn.name} (built-in) — ${builtIn.description}`);
  }
  lines.push("- continueConversation sends the message as the next user message; openUrl only accepts http/https URLs; createBot only creates a bot when the user clicks the card's submit button.");
  lines.push("", "Components:");
  for (const [name, component] of Object.entries(ctx.catalog.components)) {
    const accepts = component.slots?.includes("default") ? " [accepts children]" : "";
    const events = component.events?.length ? ` [events: ${component.events.join(", ")}]` : "";
    lines.push(`- ${name}: ${ctx.formatZodType(component.props)} — ${component.description || ""}${accepts}${events}`);
  }
  lines.push(
    "",
    "Integrity rules:",
    "1. root names an existing element key; every children/slots reference resolves to an existing element.",
    "2. Every element includes children (use [] for leaves). Named slots use a top-level slots object, never slots.default.",
    "3. visible, repeat, watch and on live on the element object, never inside props.",
    "4. Use realistic sample data; never leave displayed arrays empty.",
    "",
    "Example:",
    JSON.stringify({
      root: "card",
      elements: {
        card: { type: "Card", props: { title: "Weekly report", description: "Snapshot of this week" }, children: ["body", "actions"] },
        body: { type: "Stack", props: { direction: "vertical", gap: "md" }, children: ["metrics", "summary"] },
        metrics: {
          type: "Grid",
          props: { columns: 2, gap: "md" },
          children: ["m1", "m2"],
        },
        m1: { type: "Metric", props: { label: "Revenue", value: "$48.2k", hint: "+12% vs last week", trend: "up" }, children: [] },
        m2: { type: "Metric", props: { label: "Active users", value: "1,284", hint: "+3.1%", trend: "up" }, children: [] },
        summary: { type: "Text", props: { text: "Revenue grew 12% this week.", variant: "body" }, children: [] },
        actions: { type: "Stack", props: { direction: "horizontal", gap: "sm" }, children: ["ask"] },
        ask: {
          type: "Button",
          props: { label: "Tell me more", variant: "primary" },
          on: { press: { action: "continueConversation", params: { message: "Tell me more about this week" } } },
          children: [],
        },
      },
    }),
  );
  return lines.join("\n");
}

const renderSchema = { ...schema, promptTemplate } as unknown as Schema;
const renderSchemaForCatalog = renderSchema as typeof schema;

export const jsonRenderCatalog = defineCatalog(renderSchemaForCatalog, {
  components: componentDefinitions,
  actions: actionDefinitions,
});

export type JsonRenderCatalog = typeof jsonRenderCatalog;

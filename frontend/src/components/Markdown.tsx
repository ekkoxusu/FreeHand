import { createContext, memo, useContext, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useI18n } from "../i18n";
import { splitStableMarkdown, stabilizeStreamingMarkdown } from "../chat/markdownStream";

interface CodeProps {
  className?: string;
  children?: ReactNode;
}

const MemoCodeBlock = memo(function CodeBlock({ className, children }: CodeProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const text = String(children ?? "").replace(/\n$/, "");
  const lang = (className || "").replace(/^language-/, "");
  return (
    <div className={`code-block ${wrap ? "wrap" : ""}`}>
      <div className="code-toolbar">
        <span className="code-lang">{lang || t("Code")}</span>
        <button
          className="mini-btn"
          onClick={() => setWrap((v) => !v)}
          aria-pressed={wrap}
          title={t("Wrap")}
        >
          {t("Wrap")}
        </button>
        <button
          className="mini-btn"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? t("Copied!") : t("Copy code")}
        </button>
      </div>
      <pre>
        <code className={className}>{text}</code>
      </pre>
    </div>
  );
});

interface MarkdownActions {
  onFile?: (path: string) => void;
  resolveImage?: (path: string) => string | null;
}

const MarkdownActionsContext = createContext<MarkdownActions>({});

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const { onFile } = useContext(MarkdownActionsContext);
  const url = href || "";
  if (/^(https?:|mailto:|#)/i.test(url)) {
    return (
      <a href={url} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  }
  if (onFile && url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    const path = decodeURIComponent(url.replace(/^\.\//, ""));
    return (
      <button
        type="button"
        className="file-link"
        data-file={path}
        onClick={() => onFile(path)}
      >
        {children}
      </button>
    );
  }
  return <span>{children}</span>;
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const { onFile, resolveImage } = useContext(MarkdownActionsContext);
  const url = typeof src === "string" ? src : "";
  if (url.startsWith("data:") || /^https?:/i.test(url)) {
    return <img src={url} alt={alt || ""} loading="lazy" />;
  }
  const path = decodeURIComponent(url.replace(/^\.\//, ""));
  const local = resolveImage && url ? resolveImage(path) : null;
  if (local) {
    return (
      <button
        type="button"
        className="md-image-btn"
        onClick={() => onFile?.(path)}
      >
        <img src={local} alt={alt || url} loading="lazy" />
      </button>
    );
  }
  if (onFile && url) {
    return (
      <button type="button" className="file-link" onClick={() => onFile(url)}>
        {alt || url}
      </button>
    );
  }
  return <span>{alt}</span>;
}

const REMARK_PLUGINS = [remarkGfm];
const URL_TRANSFORM = (url: string) =>
  url.startsWith("javascript:") || url.startsWith("data:text/html") ? "" : url;
const MARKDOWN_COMPONENTS = {
  a: MarkdownLink,
  img: MarkdownImage,
  pre: ({ children }: { children?: ReactNode }) => <>{children}</>,
  code: ({ className, children }: CodeProps) => {
    const isBlock = typeof className === "string" && className.includes("language-");
    if (isBlock || String(children ?? "").includes("\n")) {
      return <MemoCodeBlock className={className}>{children}</MemoCodeBlock>;
    }
    return <code className="inline-code">{children}</code>;
  },
};

const MemoReactMarkdown = memo(function MarkdownBlock({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={URL_TRANSFORM}
      components={MARKDOWN_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  );
});

export const Markdown = memo(function Markdown({
  text,
  onFile,
  resolveImage,
}: {
  text: string;
  onFile?: (path: string) => void;
  resolveImage?: (path: string) => string | null;
}) {
  const actions = useMemo(() => ({ onFile, resolveImage }), [onFile, resolveImage]);
  const { stable, tail } = useMemo(() => {
    const stabilized = stabilizeStreamingMarkdown(text);
    const parts = splitStableMarkdown(stabilized);
    return parts.stable ? parts : { stable: "", tail: stabilized };
  }, [text]);
  return (
    <MarkdownActionsContext.Provider value={actions}>
      <div className="markdown">
        {stable ? <MemoReactMarkdown text={stable} /> : null}
        <MemoReactMarkdown text={tail} />
      </div>
    </MarkdownActionsContext.Provider>
  );
});

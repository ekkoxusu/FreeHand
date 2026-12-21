import { useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useI18n } from "../i18n";

interface CodeProps {
  className?: string;
  children?: ReactNode;
}

function CodeBlock({ className, children }: CodeProps) {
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
}

export function Markdown({
  text,
  onFile,
  resolveImage,
}: {
  text: string;
  onFile?: (path: string) => void;
  resolveImage?: (path: string) => string | null;
}) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (url.startsWith("javascript:") || url.startsWith("data:text/html") ? "" : url)}
        components={{
          a: ({ href, children }) => {
            const url = href || "";
            if (/^(https?:|mailto:|#)/i.test(url)) {
              return (
                <a href={url} target="_blank" rel="noreferrer noopener">
                  {children}
                </a>
              );
            }
            if (onFile && url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
              return (
                <button
                  type="button"
                  className="file-link"
                  data-file={decodeURIComponent(url.replace(/^\.\//, ""))}
                  onClick={() => onFile(decodeURIComponent(url.replace(/^\.\//, "")))}
                >
                  {children}
                </button>
              );
            }
            return <span>{children}</span>;
          },
          img: ({ src, alt }) => {
            const url = typeof src === "string" ? src : "";
            if (url.startsWith("data:") || /^https?:/i.test(url)) {
              return <img src={url} alt={alt || ""} loading="lazy" />;
            }
            const local = resolveImage && url ? resolveImage(decodeURIComponent(url.replace(/^\.\//, ""))) : null;
            if (local) {
              return (
                <button
                  type="button"
                  className="md-image-btn"
                  onClick={() => onFile?.(decodeURIComponent(url.replace(/^\.\//, "")))}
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
          },
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children }) => {
            const isBlock = typeof className === "string" && className.includes("language-");
            if (isBlock || String(children ?? "").includes("\n")) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return <code className="inline-code">{children}</code>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

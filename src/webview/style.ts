/** The look of every panel. Colours come from the person's theme, with GitHub's green, red and purple for meaning. */
export const CSS = `
:root{--line:var(--vscode-panel-border,#8884);--soft:var(--vscode-editorWidget-background,#8881);--muted:var(--vscode-descriptionForeground);--link:var(--vscode-textLink-foreground);
--green:#1a7f37;--red:#cf222e;--purple:#8250df;--amber:#9a6700;--add:#1a7f3722;--addw:#1a7f3755;--del:#cf222e1c;--delw:#cf222e4d;--r:8px;--bar:46px;
--k:#cf222e;--s:#0a3069;--c:#6e7781;--f:#8250df;--n:#0550ae;--t:#116329}
body.vscode-dark,body.vscode-high-contrast{--green:#3fb950;--red:#f85149;--purple:#a371f7;--amber:#d29922;--add:#2ea04326;--addw:#2ea04366;--del:#f8514922;--delw:#f8514960;--k:#ff7b72;--s:#a5d6ff;--c:#8b949e;--f:#d2a8ff;--n:#79c0ff;--t:#7ee787}
*{box-sizing:border-box}
body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);line-height:1.5;color:var(--vscode-foreground);padding:0 20px 40px;margin:0}
main.narrow{max-width:920px;margin:0 auto}
h1{font-size:1.6em;font-weight:600;margin:18px 0 6px;line-height:1.3}h1 .muted{font-weight:300}h2{font-size:1.1em;font-weight:600;margin:22px 0 8px}
header{display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap}
p{margin:8px 0}.line{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:6px 0}.grow{flex:1;min-width:180px}.muted{color:var(--muted)}.small{font-size:.9em}
.card{border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;margin:12px 0;background:var(--soft)}.card.off{opacity:.7}.card.ok{border-color:var(--green)}.card.off .fields{display:none}
.fields>*{margin:8px 0}
input[type=text],textarea,select{font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--line));padding:5px 8px;border-radius:6px}
input[type=text],textarea{width:100%}textarea{resize:vertical}input[type=checkbox]{accent-color:var(--vscode-button-background);vertical-align:-2px}
select{color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background);max-width:100%}
button{font:inherit;cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid var(--vscode-button-border,transparent);border-radius:6px;padding:5px 12px}
button:hover:not(:disabled){filter:brightness(1.12)}button:disabled{opacity:.5;cursor:default}
button.primary{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}button.go{color:#fff;background:#1f883d}
button.link{background:none;border:0;padding:0;color:var(--link);text-align:left;overflow-wrap:anywhere}button.link:hover{text-decoration:underline}button.quiet{background:none;border-color:transparent;color:var(--muted);padding:2px 6px}
:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:1px}
code,.mono{font-family:var(--vscode-editor-font-family,monospace);font-size:.92em}code{background:var(--vscode-textCodeBlock-background,#8882);border-radius:4px;padding:1px 5px}
.pill{display:inline-block;border-radius:12px;padding:1px 9px;margin-left:6px;font-size:.9em;color:var(--vscode-badge-foreground);background:var(--vscode-badge-background)}
.pill.outline{background:none;color:var(--muted);border:1px solid var(--line)}
.state{display:inline-block;border-radius:16px;padding:4px 12px;color:#fff;font-weight:600;background:#1f883d}.state.draft{background:#59636e}.state.merged{background:#8250df}.state.closed{background:#cf222e}
.ref{color:var(--link);background:color-mix(in srgb,var(--link) 14%,transparent);border-radius:6px;padding:2px 7px}
.avatar{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;color:#fff;font-weight:600;flex:none}
.error{color:var(--vscode-errorForeground)}.note{border-left:3px solid var(--amber);padding:4px 10px;background:var(--soft);border-radius:0 6px 6px 0}
.plus,.passed,.merged-t{color:var(--green)}.minus,.failed{color:var(--red)}.running{color:var(--amber)}
#say{position:fixed;right:20px;bottom:20px;max-width:420px;z-index:9}#say:not(:empty){padding:10px 14px;border-radius:var(--r);border:1px solid var(--line);background:var(--vscode-notifications-background,var(--vscode-editorWidget-background));color:var(--vscode-foreground);box-shadow:0 4px 16px #0006}#say.error{border-color:var(--red)}
footer{border-top:1px solid var(--line);margin-top:18px;padding-top:12px;display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.bar{position:sticky;top:0;z-index:5;min-height:var(--bar);display:flex;align-items:flex-end;gap:4px;border-bottom:1px solid var(--line);background:var(--vscode-editor-background);margin:12px 0 16px}
.tab{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--vscode-foreground);padding:10px 12px}.tab[aria-selected=true]{border-bottom-color:#fd8c73;font-weight:600}.bar .right{margin-left:auto;display:flex;align-items:center;gap:10px;padding-bottom:6px;position:relative}
.pop{position:absolute;right:0;top:100%;width:min(460px,86vw);z-index:8;box-shadow:0 8px 24px #0007;background:var(--vscode-editorWidget-background,var(--vscode-editor-background))}
.talk{display:flex;gap:12px;margin:14px 0}.talk>.box{flex:1;min-width:0}.box{border:1px solid var(--line);border-radius:var(--r);overflow:hidden}.box>.top{background:var(--soft);padding:8px 14px;border-bottom:1px solid var(--line)}.box>.in{padding:6px 14px}.event{padding:6px 0 6px 40px}
.checks>div{display:flex;gap:10px;padding:9px 14px;border-top:1px solid var(--line)}.checks>div:first-child{border-top:0}
.commit{display:flex;gap:12px;align-items:center;padding:10px 14px;border-top:1px solid var(--line)}.commit:first-child{border-top:0}.commit:hover{background:var(--vscode-list-hoverBackground)}
.files{display:grid;grid-template-columns:minmax(180px,270px) minmax(0,1fr);gap:18px}.files.solo{grid-template-columns:minmax(0,1fr)}.files.solo>.tree{display:none}
.tree{position:sticky;top:calc(var(--bar) + 8px);align-self:start;max-height:calc(100vh - var(--bar) - 20px);overflow:auto}
.tree button{display:flex;gap:6px;width:100%;background:none;border:0;color:inherit;text-align:left;padding:3px 6px;border-radius:5px;white-space:nowrap}.tree button:hover{background:var(--vscode-list-hoverBackground)}.tree button.seen{opacity:.55}.tree ul{list-style:none;padding-left:14px;margin:0}.tree>ul{padding-left:0}.tree .name{overflow:hidden;text-overflow:ellipsis;flex:1}
.file{border:1px solid var(--line);border-radius:var(--r);margin:0 0 16px;scroll-margin-top:calc(var(--bar) + 8px)}.file>.top{position:sticky;top:var(--bar);z-index:3;display:flex;gap:10px;align-items:center;padding:6px 10px;background:var(--vscode-editorWidget-background,var(--vscode-editor-background));border-radius:var(--r) var(--r) 0 0;border-bottom:1px solid var(--line)}
.file .path{font-family:var(--vscode-editor-font-family,monospace);font-weight:600;overflow-wrap:anywhere}.file.shut>.body{display:none}.file>.body{overflow-x:auto}.file .none{padding:18px;text-align:center}
.blocks{display:inline-flex;gap:1px}.blocks i{width:8px;height:8px;background:var(--line);border-radius:1px}.blocks .a{background:var(--green)}.blocks .d{background:var(--red)}
table.diff{border-collapse:collapse;width:100%;font-family:var(--vscode-editor-font-family,monospace);font-size:var(--vscode-editor-font-size,12px);line-height:1.55}table.diff.split{table-layout:fixed}
.diff td{padding:0 10px;vertical-align:top;white-space:pre-wrap;overflow-wrap:anywhere}.diff td.no{width:46px;min-width:46px;text-align:right;color:var(--muted);user-select:none;padding:0 8px}.diff td.sign{width:18px;padding:0 0 0 6px;user-select:none}
.diff .add{background:var(--add)}.diff .del{background:var(--del)}.diff .add .w{background:var(--addw);border-radius:2px}.diff .del .w{background:var(--delw);border-radius:2px}.diff .blank{background:var(--soft)}.diff tr.hunk td{background:color-mix(in srgb,var(--link) 12%,transparent);color:var(--muted);padding:4px 10px}
.diff tr.thread>td{white-space:normal;font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);padding:10px 14px;background:var(--vscode-editor-background)}
.hljs-keyword,.hljs-doctag,.hljs-meta,.hljs-selector-tag{color:var(--k)}.hljs-string,.hljs-regexp{color:var(--s)}.hljs-comment,.hljs-quote{color:var(--c);font-style:italic}.hljs-title,.hljs-section{color:var(--f)}.hljs-number,.hljs-literal,.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-property,.hljs-symbol,.hljs-selector-class,.hljs-selector-id{color:var(--n)}.hljs-name,.hljs-tag,.hljs-type,.hljs-built_in{color:var(--t)}
.md>*:first-child{margin-top:6px}.md pre{background:var(--vscode-textCodeBlock-background,#8882);border-radius:6px;padding:10px 12px;overflow:auto}.md pre code{background:none;padding:0}.md blockquote{margin:8px 0;padding-left:12px;border-left:3px solid var(--line);color:var(--muted)}.md table{border-collapse:collapse;display:block;overflow:auto}.md th,.md td{border:1px solid var(--line);padding:4px 10px}.md h3,.md h4{margin:14px 0 6px}.md{overflow-wrap:anywhere}
.pick{max-height:340px;overflow:auto}.pick label{display:flex;gap:8px;align-items:center;padding:3px 4px;border-radius:5px}.pick label:hover{background:var(--vscode-list-hoverBackground)}.kind{width:1.2em;text-align:center;font-weight:700}.kind.added{color:var(--green)}.kind.deleted{color:var(--red)}.kind.modified,.kind.renamed{color:var(--amber)}
ul.steps{list-style:none;padding:0}
@media (max-width:760px){.files{grid-template-columns:minmax(0,1fr)}.files>.tree{display:none}.talk>.avatar{display:none}.event{padding-left:0}}
`;

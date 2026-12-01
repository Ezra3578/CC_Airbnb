# Delivery 4 – Prototype, Resilience & Final Architecture

Final integrated report: [`group4_delivery4.pdf`](group4_delivery4.pdf).

| Path | Content |
|------|---------|
| `main.tex` | Report entry point (preamble, TikZ styles for the diagrams) |
| `chapters/` | One file per section (executive summary … conclusions) |
| `diagrams/` | `prototype-aws.pdf` (Figure 1, generated from `../prototype/docs/diagram/` with the course `diagramlib.py`) and the TikZ sources of the other figures (IaC pipeline, booking sequence, booking flow, final architecture) |
| `references/bibliography.bib` | Bibliography (biblatex + biber) |

The prototype itself (AWS CDK in TypeScript, Lambda code, test clients, logs used as
evidence) lives in `../prototype/`.

## Build

```bash
cd delivery_4
latexmk -pdf -outdir=build main.tex      # pdflatex + biber
cp build/main.pdf group4_delivery4.pdf
```

Without latexmk: `pdflatex -output-directory=build main.tex`, then
`biber --input-directory=build --output-directory=build main`, then `pdflatex` twice more.

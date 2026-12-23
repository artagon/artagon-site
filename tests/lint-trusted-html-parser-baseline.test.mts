// LAYOUT-11A: preserve parser and source-map observations as controls.
import { parse, transform } from "@astrojs/compiler-rs";
import { SourceMapConsumer, SourceMapGenerator } from "source-map-js";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function generatedSinkPositions(code: string) {
  const file = ts.createSourceFile(
    "fixture.js",
    code,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.JS,
  );
  const positions: { line: number; column: number }[] = [];
  function walk(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "$$unescapeHTML"
    ) {
      const pos = file.getLineAndCharacterOfPosition(
        node.expression.getStart(file),
      );
      positions.push({ line: pos.line + 1, column: pos.character });
    }
    ts.forEachChild(node, walk);
  }
  walk(file);
  return positions;
}

function exactOriginalPosition(
  consumer: SourceMapConsumer,
  position: { line: number; column: number },
) {
  const matches: {
    path: string | null;
    line: number | null;
    column: number | null;
  }[] = [];
  consumer.eachMapping((entry) => {
    if (
      entry.generatedLine === position.line &&
      entry.generatedColumn === position.column
    ) {
      matches.push({
        path: entry.source,
        line: entry.originalLine,
        column: entry.originalColumn,
      });
    }
  });
  expect(
    matches,
    `expected one exact source-map entry at ${position.line}:${position.column}`,
  ).toHaveLength(1);
  return matches[0]!;
}

describe("LAYOUT-11A Astro parser and source-map controls", () => {
  for (const source of [
    "<div set:html={null} />",
    "🌈<div set:html={null} />",
    "<p>é🌈</p><div set:html={null} /><div set:html={null} />",
  ]) {
    it(`maps every generated raw call to its source attribute: ${source}`, () => {
      const result = transform(source, {
        filename: "fixture.astro",
        sourcemap: "external",
        internalURL: "astro/compiler-runtime",
      });
      expect(
        result.diagnostics.filter(({ severity }) => severity === "error"),
      ).toEqual([]);
      const consumer = new SourceMapConsumer(JSON.parse(result.map));
      const actual = generatedSinkPositions(result.code).map((position) =>
        exactOriginalPosition(consumer, position),
      );
      const starts = [...source.matchAll(/set:html/g)].map(
        (match) => match.index,
      );
      expect(actual).toEqual(
        starts.map((column) => ({ path: "fixture.astro", line: 1, column })),
      );
    });
  }

  it("reports malformed Astro rather than accepting a partial parse", () => {
    const source = "<div set:html={foo(} />";
    const diagnostics = parse(source).diagnostics;
    expect(diagnostics.some(({ severity }) => severity === "error")).toBe(true);
  });

  it("shows a nearest-preceding source-map lookup is not an exact mapping", () => {
    const generator = new SourceMapGenerator({ file: "fixture.js" });
    generator.addMapping({
      generated: { line: 1, column: 0 },
      original: { line: 1, column: 3 },
      source: "fixture.astro",
    });
    const consumer = new SourceMapConsumer(generator.toJSON());
    const mapped = consumer.originalPositionFor({ line: 1, column: 7 });
    const exact: number[] = [];
    consumer.eachMapping((entry) => {
      if (entry.generatedLine === 1 && entry.generatedColumn === 7)
        exact.push(entry.generatedColumn);
    });
    expect(mapped.column).toBe(3);
    expect(exact).toEqual([]);
  });

  it("shows one generated position can have ambiguous original mappings", () => {
    const generator = new SourceMapGenerator({ file: "fixture.js" });
    for (const column of [3, 9]) {
      generator.addMapping({
        generated: { line: 1, column: 0 },
        original: { line: 1, column },
        source: "fixture.astro",
      });
    }
    const consumer = new SourceMapConsumer(generator.toJSON());
    const originals: number[] = [];
    consumer.eachMapping((entry) => {
      if (entry.generatedLine === 1 && entry.generatedColumn === 0) {
        if (entry.originalColumn === null)
          throw new Error("Missing original column");
        originals.push(entry.originalColumn);
      }
    });
    expect(originals.sort((a, b) => a - b)).toEqual([3, 9]);
    expect([3, 9]).toContain(
      consumer.originalPositionFor({ line: 1, column: 0 }).column,
    );
  });
});

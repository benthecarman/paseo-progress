// Lightweight parser & table renderer for CSV, JSON, and JSONL deliverables
// (eval results, benchmark summaries, model comparisons) inside PreviewContent.
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import React, { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { raised } from "./surfaces";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

export interface ParsedTable {
  columns: string[];
  rows: string[][];
  truncatedRows: boolean;
}

const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLS = 16;

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Math.round(value * 10000) / 10000);
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function tableFromObjects(objects: Array<Record<string, unknown>>): ParsedTable | null {
  if (!objects.length) return null;
  const colSet = new Set<string>();
  for (const obj of objects.slice(0, MAX_TABLE_ROWS)) {
    for (const key of Object.keys(obj)) {
      if (colSet.size < MAX_TABLE_COLS) colSet.add(key);
    }
  }
  const columns = [...colSet];
  if (!columns.length) return null;
  const sliced = objects.slice(0, MAX_TABLE_ROWS);
  const rows = sliced.map((obj) => columns.map((col) => formatCell(obj[col])));
  return { columns, rows, truncatedRows: objects.length > MAX_TABLE_ROWS };
}

export function tryParseTable(path: string | undefined, text: string): ParsedTable | null {
  const ext = path?.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  if (ext === ".csv") {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return null;
    const columns = parseCsvLine(lines[0]).slice(0, MAX_TABLE_COLS);
    if (columns.length < 2) return null;
    const dataLines = lines.slice(1, MAX_TABLE_ROWS + 1);
    const rows = dataLines.map((line) => {
      const cells = parseCsvLine(line);
      return columns.map((_, idx) => cells[idx] ?? "");
    });
    return { columns, rows, truncatedRows: lines.length - 1 > MAX_TABLE_ROWS };
  }

  if (ext === ".json") {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const objects = parsed.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x));
        if (objects.length > 0) return tableFromObjects(objects);
      } else if (parsed && typeof parsed === "object") {
        const entries = Object.entries(parsed as Record<string, unknown>);
        if (entries.length === 0) return null;
        // Nested object-of-objects (e.g., { model_a: { score: 0.9 }, model_b: { score: 0.85 } })
        const allObjects = entries.every(([, v]) => Boolean(v) && typeof v === "object" && !Array.isArray(v));
        if (allObjects && entries.length >= 2) {
          const flattened = entries.map(([name, val]) => ({ name, ...(val as Record<string, unknown>) }));
          return tableFromObjects(flattened);
        }
        // Flat key-value summary
        return {
          columns: ["Key", "Value"],
          rows: entries.slice(0, MAX_TABLE_ROWS).map(([k, v]) => [k, formatCell(v)]),
          truncatedRows: entries.length > MAX_TABLE_ROWS,
        };
      }
    } catch {
      return null;
    }
  }

  if (ext === ".jsonl") {
    const objects: Array<Record<string, unknown>> = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) objects.push(obj as Record<string, unknown>);
      } catch {}
      if (objects.length > MAX_TABLE_ROWS) break;
    }
    if (objects.length > 0) return tableFromObjects(objects);
  }

  return null;
}

export function StructuredTextPreview({
  colors,
  path,
  text,
  monoFont,
  dimmed,
  truncatedNote,
}: {
  colors: Colors;
  path?: string;
  text: string;
  monoFont: string;
  dimmed: boolean;
  truncatedNote?: React.ReactNode;
}) {
  const table = useMemo(() => tryParseTable(path, text), [path, text]);
  const [mode, setMode] = useState<"table" | "raw">("table");

  if (!table) {
    return (
      <View style={{ padding: 10, borderRadius: 6, backgroundColor: colors.surface0, opacity: dimmed ? 0.6 : 1 }}>
        <Text selectable style={{ color: colors.foreground, fontFamily: monoFont, fontSize: 12, lineHeight: 18 }}>
          {text}
        </Text>
        {truncatedNote}
      </View>
    );
  }

  return (
    <View style={{ gap: 8, opacity: dimmed ? 0.6 : 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {(["table", "raw"] as const).map((option) => (
          <Pressable
            key={option}
            accessibilityRole="button"
            onPress={() => setMode(option)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 5,
              ...raised(colors),
              backgroundColor: mode === option ? colors.surface2 : colors.surface1,
            }}
          >
            <Text style={{ color: mode === option ? colors.foreground : colors.foregroundMuted, fontSize: 12, fontWeight: mode === option ? "600" : "400" }}>
              {option === "table" ? "Table" : "Raw"}
            </Text>
          </Pressable>
        ))}
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, marginLeft: 4, fontVariant: ["tabular-nums"] }}>
          {table.rows.length}
          {table.truncatedRows ? "+" : ""} rows · {table.columns.length} cols
        </Text>
      </View>

      {mode === "raw" ? (
        <View style={{ padding: 10, borderRadius: 6, backgroundColor: colors.surface0 }}>
          <Text selectable style={{ color: colors.foreground, fontFamily: monoFont, fontSize: 12, lineHeight: 18 }}>
            {text}
          </Text>
          {truncatedNote}
        </View>
      ) : (
        <ScrollView horizontal style={{ borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          <View>
            <View style={{ flexDirection: "row", backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              {table.columns.map((col, idx) => (
                <Text
                  key={`${col}-${idx}`}
                  numberOfLines={1}
                  style={{
                    minWidth: 96,
                    maxWidth: 220,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    color: colors.foreground,
                    fontSize: 12,
                    fontWeight: "600",
                    borderLeftWidth: idx ? 1 : 0,
                    borderLeftColor: colors.border,
                  }}
                >
                  {col}
                </Text>
              ))}
            </View>
            {table.rows.map((row, rowIdx) => (
              <View
                key={rowIdx}
                style={{
                  flexDirection: "row",
                  borderTopWidth: rowIdx ? 1 : 0,
                  borderTopColor: colors.border,
                  backgroundColor: rowIdx % 2 === 1 ? colors.surface1 : "transparent",
                }}
              >
                {row.map((cell, colIdx) => (
                  <Text
                    key={colIdx}
                    selectable
                    numberOfLines={2}
                    style={{
                      minWidth: 96,
                      maxWidth: 220,
                      paddingHorizontal: 8,
                      paddingVertical: 5,
                      color: colors.foregroundMuted,
                      fontSize: 12,
                      fontVariant: ["tabular-nums"],
                      borderLeftWidth: colIdx ? 1 : 0,
                      borderLeftColor: colors.border,
                    }}
                  >
                    {cell}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

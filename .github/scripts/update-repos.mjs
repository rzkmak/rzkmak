#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONFIG_PATH = path.join(ROOT_DIR, "repos.json");
const README_PATH = path.join(ROOT_DIR, "README.md");

const START_MARKER = "<!-- REPOS:START -->";
const END_MARKER = "<!-- REPOS:END -->";

function escapeTableCell(value) {
  return String(value)
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}

function normalizeEntry(entry, defaultOwner) {
  const rawRepo = typeof entry === "string" ? entry : entry?.repo;
  if (!rawRepo || typeof rawRepo !== "string") {
    throw new Error(`Invalid entry in repos.json: ${JSON.stringify(entry)}`);
  }

  const trimmed = rawRepo.trim();
  const fullName = trimmed.includes("/") ? trimmed : `${defaultOwner}/${trimmed}`;
  const descriptionOverride =
    typeof entry === "object" && entry !== null && typeof entry.description === "string"
      ? entry.description.trim()
      : null;

  return { fullName, descriptionOverride };
}

async function fetchRepo(fullName, token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "rzkmak-profile-repo-sync",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`https://api.github.com/repos/${fullName}`, { headers });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Failed to fetch ${fullName}: ${response.status} ${response.statusText}${body ? ` - ${body}` : ""}`
    );
  }

  const data = await response.json();
  if (data.private) {
    throw new Error(`Refusing to include private repository "${fullName}" in public README.`);
  }

  return data;
}

function formatDate(isoTimestamp) {
  if (!isoTimestamp) return "—";
  return `\`${isoTimestamp.slice(0, 10)}\``;
}

function buildTable(items, defaultOwner) {
  const header = [
    "| Repository | Description | Language | Updated |",
    "| :--- | :--- | :--- | :--- |",
  ];

  const rows = items.map(({ data, descriptionOverride }) => {
    const displayName =
      data.owner?.login?.toLowerCase() === defaultOwner.toLowerCase()
        ? data.name
        : data.full_name;
    const archivedTag = data.archived ? " *(archived)*" : "";
    const repoCell = `**[${escapeTableCell(displayName)}](${data.html_url})**${archivedTag}`;

    const rawDescription = descriptionOverride ?? data.description ?? "";
    const descriptionCell = rawDescription ? escapeTableCell(rawDescription) : "—";
    const languageCell = data.language ? escapeTableCell(data.language) : "—";
    const updatedCell = formatDate(data.pushed_at);

    return `| ${repoCell} | ${descriptionCell} | ${languageCell} | ${updatedCell} |`;
  });

  return [...header, ...rows].join("\n");
}

function replaceMarkedSection(content, replacement) {
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(
      `Could not find valid ${START_MARKER} ... ${END_MARKER} markers in README.md`
    );
  }

  const before = content.slice(0, startIdx + START_MARKER.length);
  const after = content.slice(endIdx);
  return `${before}\n${replacement}\n${after}`;
}

async function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const defaultOwner = config.owner;
  const sortBy = config.sortBy ?? "pushedAt";

  if (!defaultOwner || !Array.isArray(config.repos) || config.repos.length === 0) {
    throw new Error("repos.json must specify a non-empty 'owner' and 'repos' array.");
  }

  const seen = new Set();
  const entries = [];
  for (const raw of config.repos) {
    const normalized = normalizeEntry(raw, defaultOwner);
    const key = normalized.fullName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      entries.push(normalized);
    }
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const results = await Promise.all(
    entries.map(async (entry, index) => ({
      ...entry,
      index,
      data: await fetchRepo(entry.fullName, token),
    }))
  );

  if (sortBy === "pushedAt") {
    results.sort((a, b) => {
      const timeA = Date.parse(a.data.pushed_at || 0);
      const timeB = Date.parse(b.data.pushed_at || 0);
      if (timeB !== timeA) return timeB - timeA;
      return a.index - b.index;
    });
  } else if (sortBy !== "manual") {
    throw new Error(`Unsupported sortBy value "${sortBy}". Expected "pushedAt" or "manual".`);
  }

  const table = buildTable(results, defaultOwner);
  const currentReadme = fs.readFileSync(README_PATH, "utf8");
  const updatedReadme = replaceMarkedSection(currentReadme, table);

  if (updatedReadme === currentReadme) {
    console.log("README.md is already up to date.");
    return;
  }

  fs.writeFileSync(README_PATH, updatedReadme, "utf8");
  console.log(`Updated README.md with ${results.length} repositories.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

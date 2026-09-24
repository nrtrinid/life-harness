import { describe, expect, it } from "vitest";

import { parseCareerSourcePackJson } from "./careerSourcePack";
import { buildCareerSourcePackFromMarkdown, type CareerSourceMarkdownFile } from "./careerSourcePackBuilder";

function fixtureFiles(extra: CareerSourceMarkdownFile[] = []): CareerSourceMarkdownFile[] {
  return [
    {
      path: "README.md",
      content: `# Career Source

## Current positioning

1. **Sample Automation Dashboard** - workflow demo.
2. **Example Scheduling Tool** - scheduling diagnostics.`
    },
    {
      path: "source_inventory.md",
      content: `# Source Inventory

## Fixture policy

- Public test data is synthetic and intentionally excludes real GPA, employer, and school history.`
    },
    {
      path: "projects/sample_automation_dashboard.md",
      content: `# Sample Automation Dashboard

## Best 3-bullet resume version

- Built a synthetic workflow dashboard using TypeScript, Node.js, SQLite, and Docker.
- Engineered mock API ingestion and deterministic board publishing.

## Claims to avoid

- Do not claim production usage without fixture evidence.

## Metrics to gather

- Demo scenarios covered.
- Scheduled fixture runs completed.

## Evidence source

- README.md
- src/demo.ts`
    },
    {
      path: "projects/example_scheduling_tool.md",
      content: `# Example Scheduling Tool

## Best 3-bullet resume version

- Built deterministic scheduling workflows with Go, queues, tests, and diagnostics.

## Claims to avoid

- Do not claim production service usage.`
    },
    {
      path: "projects/demo_inventory_service.md",
      content: `# Demo Inventory Service

## Best default bullets

- Implemented role-based access and audit logging for fictional inventory records.

## Claims to avoid

- Do not imply professional security operations experience.`
    },
    {
      path: "projects/sample_audit_tool.md",
      content: `# Sample Audit Tool

## Best default bullets

- Built synthetic audit-triage workflows with RBAC and structured logs.`
    },
    {
      path: "roles/general_swe.md",
      content: `# General SWE / Entry Level Resume Recipe

## Target story

Synthetic candidate who can ship and test software.

## Project order

1. Sample Automation Dashboard
2. Example Scheduling Tool
3. Demo Inventory Service

## Summary

\`\`\`text
Synthetic software fixture with demo project experience.
\`\`\`

## Skills

\`\`\`text
Languages: TypeScript, Go, SQL
Backend & Data: Node.js, SQLite, Docker
\`\`\`

## Recommended bullets

- Built software with tests.`
    },
    {
      path: "roles/cyber_defense.md",
      content: `# Cybersecurity / Defense Resume Recipe

## Project order

1. Demo Inventory Service
2. Sample Automation Dashboard

## Summary

\`\`\`text
Synthetic security fixture with controlled software examples.
\`\`\`

## Skills

\`\`\`text
Security: Linux, Logging, Access Control
\`\`\``
    },
    {
      path: "bullet_banks/summaries_and_skills.md",
      content: `# Summary And Skills Bank

## Summary options

\`\`\`text
Synthetic software fixture with testing and documentation examples.
\`\`\`

## Skills blocks

\`\`\`text
Languages: TypeScript, Go, SQL
Backend & Data: Node.js, SQLite, Docker
\`\`\``
    },
    {
      path: "notes/claims_to_avoid.md",
      content: `# Claims To Avoid

- Do not add usage metrics without fixture evidence.
- Do not imply professional security operations work.`
    },
    {
      path: "notes/metrics_to_gather.md",
      content: `# Metrics To Gather

## Sample Automation Dashboard

- Number of demo scenarios covered.

## Example Scheduling Tool

- Deterministic fixture test result.`
    },
    {
      path: "notes/interview_story_bank.md",
      content: `# Interview Story Bank

## Sample Automation Dashboard - Access control demo

- Situation: Fictional demo records required isolated access.
- Action: Added role checks and scoped sample records.
- Result: Synthetic workflows stayed isolated by role.`
    },
    ...extra
  ];
}

describe("buildCareerSourcePackFromMarkdown", () => {
  it("extracts modules, roles, claims, metrics, and stories from markdown", () => {
    const result = buildCareerSourcePackFromMarkdown({
      files: fixtureFiles(),
      generatedAt: "2026-06-11T00:00:00.000Z",
      sourceRepo: "fixture-career-source"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    const moduleIds = result.pack.resumeModules.map((module) => module.id);
    expect(moduleIds).toEqual(
      expect.arrayContaining([
        "example_state_university",
        "technical_skills_general",
        "sample_automation_dashboard",
        "example_scheduling_tool",
        "demo_inventory_service",
        "sample_audit_tool",
        "example_retail_associate",
        "sample_support_assistant"
      ])
    );
    expect(result.pack.roleRecipes.map((recipe) => recipe.id)).toEqual(
      expect.arrayContaining(["general_swe", "cyber_defense"])
    );
    expect(result.pack.roleRecipes.find((recipe) => recipe.id === "general_swe")?.preferredModuleIds).toEqual([
      "sample_automation_dashboard",
      "example_scheduling_tool",
      "demo_inventory_service"
    ]);
    expect(result.pack.claimsSafety.globalClaimsToAvoid.length).toBeGreaterThan(0);
    expect(result.pack.metricsToGather.some((metric) => metric.moduleId === "sample_automation_dashboard")).toBe(true);
    expect(result.pack.interviewStories[0]).toMatchObject({
      id: "sample_automation_dashboard_access_control_demo",
      title: "Sample Automation Dashboard - Access control demo"
    });
  });

  it("emits a valid Career Source Pack v1 with resume placement metadata", () => {
    const result = buildCareerSourcePackFromMarkdown({
      files: fixtureFiles(),
      generatedAt: "2026-06-11T00:00:00.000Z"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const parsed = parseCareerSourcePackJson(JSON.stringify(result.pack));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const automationDashboard = parsed.pack.resumeModules.find((module) => module.id === "sample_automation_dashboard");
    expect(automationDashboard?.resumePlacement).toMatchObject({
      section: "projects",
      heading: "Sample Automation Dashboard",
      order: 10
    });
  });

  it("omits secret-like source lines and keeps the generated pack importable", () => {
    const result = buildCareerSourcePackFromMarkdown({
      files: fixtureFiles([
        {
          path: "projects/secret_line.md",
          content: `# Secret Line

## Best default bullets

- Built a thing with SUPABASE_SERVICE_ROLE copied into notes.
- Built a safe thing.`
        }
      ]),
      generatedAt: "2026-06-11T00:00:00.000Z"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.warnings.some((warning) => warning.includes("Omitted secret-like content"))).toBe(true);
    expect(JSON.stringify(result.pack)).not.toContain("SUPABASE_SERVICE_ROLE");
    expect(parseCareerSourcePackJson(JSON.stringify(result.pack)).ok).toBe(true);
  });

  it("warns on PII-like source text without failing generation", () => {
    const result = buildCareerSourcePackFromMarkdown({
      files: fixtureFiles([
        {
          path: "notes/pii.md",
          content: "Reach me at test@example.com."
        }
      ]),
      generatedAt: "2026-06-11T00:00:00.000Z"
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.some((warning) => warning.toLowerCase().includes("email"))).toBe(true);
  });
});

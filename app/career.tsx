import { Link } from "expo-router";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { Notice, type NoticeState } from "../src/components/Notice";
import { PageHeader } from "../src/components/PageHeader";
import { Screen } from "../src/components/Screen";
import { Section } from "../src/components/Section";
import { styles } from "../src/components/styles";
import { buildCareerPipelineState } from "../src/core/careerPipeline";
import { buildJobFindingsSummary, formatJobRunFinding } from "../src/core/jobFindings";
import { formatFitScore } from "../src/core/jobScout";
import { useLifeHarness } from "../src/state/LifeHarnessState";

const CAREER_TOOL_LINKS = [
  { href: "/career-intake", label: "Intake", description: "Create an application card directly" },
  { href: "/candidate-intake", label: "Paste", description: "Paste a job posting into the queue" },
  { href: "/job-candidates", label: "Queue", description: "Review and approve candidates" },
  { href: "/resume-bank", label: "Bank", description: "Resume modules for applications" },
  { href: "/job-sources", label: "Sources", description: "Run approved job sources" }
] as const;

export default function CareerScreen() {
  const {
    jobCandidates,
    cards,
    jobSources,
    jobSourceRuns,
    runFitFinder,
    isBatchRunning,
    batchRunProgress
  } = useLifeHarness();
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [lastFitResult, setLastFitResult] = useState<{
    createdCount: number;
    skippedDuplicates: number;
    errorCount: number;
  } | null>(null);
  const now = new Date();
  const pipeline = buildCareerPipelineState(jobCandidates, cards, jobSources, jobSourceRuns, now);
  const findings = buildJobFindingsSummary(jobCandidates, jobSources, jobSourceRuns, now);

  const chips = [
    {
      label: `${pipeline.candidatesWaiting} in queue`,
      accent: pipeline.candidatesWaiting > 0
    },
    {
      label: `${pipeline.activeApplications.length} active apps`,
      accent: pipeline.activeApplications.length > 0
    },
    {
      label: `${pipeline.followUpsDue.length} follow-ups`,
      accent: pipeline.followUpsDue.length > 0
    },
    {
      label: `${pipeline.dueSources} due sources`,
      accent: pipeline.dueSources > 0
    }
  ];

  async function handleFindFitJobs() {
    const result = await runFitFinder();
    setLastFitResult({
      createdCount: result.createdCandidateIds.length,
      skippedDuplicates: result.skippedDuplicates,
      errorCount: result.errors.length
    });
    setNotice({
      kind: result.ok ? "success" : result.runnerUnreachable ? "warning" : "info",
      message: result.message
    });
  }

  const runningLabel = batchRunProgress
    ? `Running ${batchRunProgress.sourceName} (${batchRunProgress.current}/${batchRunProgress.total})…`
    : "Finding fit matches…";

  return (
    <Screen>
      {notice ? <Notice kind={notice.kind} message={notice.message} /> : null}
      <PageHeader
        title="Career"
        subtitle="Contracts, resume artifacts, and application momentum."
        chips={chips}
      />

      <View style={{ gap: 8, marginBottom: 16 }}>
        <Pressable
          style={[styles.primaryAction, isBatchRunning && { opacity: 0.7 }]}
          onPress={() => void handleFindFitJobs()}
          disabled={isBatchRunning}
        >
          <Text style={styles.primaryActionText}>
            {isBatchRunning ? runningLabel : "Find jobs that fit me"}
          </Text>
        </Pressable>
        <Text style={styles.helpText}>
          Run approved sources, score matches, then apply to one.
        </Text>
        <Text style={styles.helpText}>
          Find fits, then apply to one. Do not tune sources before sending an application.
        </Text>
        {lastFitResult ? (
          <Text style={styles.bodyText}>
            Last find: {lastFitResult.createdCount} new - {lastFitResult.skippedDuplicates}{" "}
            duplicate{lastFitResult.skippedDuplicates === 1 ? "" : "s"} -{" "}
            {lastFitResult.errorCount} error{lastFitResult.errorCount === 1 ? "" : "s"}
          </Text>
        ) : null}
        {lastFitResult && lastFitResult.createdCount > 0 ? (
          <Link href="/job-candidates" asChild>
            <Pressable style={styles.secondaryAction}>
              <Text style={styles.secondaryActionText}>Open Queue to review matches</Text>
            </Pressable>
          </Link>
        ) : null}
      </View>

      <Section title="Next career move">
        <Text style={styles.titleText}>{findings.nextMove.title}</Text>
        <Text style={styles.bodyText}>{findings.nextMove.body}</Text>
        {findings.nextMove.kind === "review_candidate" ? (
          <>
            <Text style={styles.helpText}>
              {formatFitScore(
                findings.nextMove.candidate.fitScore,
                findings.nextMove.candidate.fitLabel
              )}
              {findings.nextMove.sourceName ? ` - ${findings.nextMove.sourceName}` : ""}
            </Text>
            {findings.nextMove.candidate.fitReasons[0] ? (
              <Text style={styles.listItem}>{findings.nextMove.candidate.fitReasons[0]}</Text>
            ) : null}
          </>
        ) : null}
        <Link href={findings.nextMove.targetRoute} asChild>
          <Pressable style={styles.primaryAction}>
            <Text style={styles.primaryActionText}>{findings.nextMove.ctaLabel}</Text>
          </Pressable>
        </Link>
      </Section>

      {pipeline.lastRun ? (
        <Text style={styles.helpText}>
          Last source run: {pipeline.lastRun.sourceName} · {pipeline.lastRun.createdCount} created ·{" "}
          {pipeline.lastRun.timestamp.slice(0, 16).replace("T", " ")}
        </Text>
      ) : (
        <Text style={styles.helpText}>No source runs yet — open Sources or Setup to get started.</Text>
      )}
      {findings.latestRun ? (
        <Text style={styles.helpText}>
          Latest findings: {findings.latestRun.sourceName} - {formatJobRunFinding(findings.latestRun)}
        </Text>
      ) : null}

      <View style={styles.checklist}>
        {CAREER_TOOL_LINKS.map((item) => (
          <Link key={item.href} href={item.href} asChild>
            <Pressable style={styles.chatSuggestionCard}>
              <Text style={styles.chatSuggestionCardText}>{item.label}</Text>
              <Text style={styles.helpText}>{item.description}</Text>
            </Pressable>
          </Link>
        ))}
      </View>
    </Screen>
  );
}

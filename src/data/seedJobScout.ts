import { createJobCandidate, createResumeModule } from "../core/jobScout";
import { NORTHROP_WORKDAY_CXS_URL, QUALCOMM_WORKDAY_CXS_URL } from "../core/jobSourceHealth";
import type { JobCandidate, JobSource, ResumeModule } from "../core/types";

export const seedResumeModules: ResumeModule[] = [
  createResumeModule({
    id: "resume-sample-automation",
    title: "Sample Automation Dashboard",
    category: "project",
    summary: "Synthetic dashboard demo for workflow automation and reporting.",
    tags: ["automation", "dashboard", "testing"],
    bullets: [
      "Built a fictional workflow dashboard with deterministic sample data",
      "Added automated checks for demo status updates"
    ],
    skills: ["TypeScript", "testing", "automation"],
    projects: ["Sample Automation Dashboard"],
    bestFor: ["software", "full_stack"],
    proof: ["Synthetic demo fixture"],
    isActive: true,
    resumePlacement: {
      section: "projects",
      heading: "Sample Automation Dashboard",
      detail: "TypeScript, automation, testing",
      date: "Demo",
      order: 20
    }
  }),
  createResumeModule({
    id: "resume-demo-inventory",
    title: "Demo Inventory Service",
    category: "project",
    summary: "Synthetic inventory API fixture with deterministic validation.",
    tags: ["api", "inventory", "testing"],
    bullets: [
      "Implemented fictional inventory endpoints for demo records",
      "Validated sample inputs with repeatable tests"
    ],
    skills: ["API design", "TypeScript", "testing"],
    projects: ["Demo Inventory Service"],
    bestFor: ["software", "full_stack"],
    proof: ["Synthetic demo fixture"],
    isActive: true,
    resumePlacement: {
      section: "projects",
      heading: "Demo Inventory Service",
      detail: "TypeScript, API design, testing",
      date: "Demo",
      order: 30
    }
  }),
  createResumeModule({
    id: "resume-example-scheduler",
    title: "Example Scheduling Tool",
    category: "project",
    summary: "Synthetic scheduling workflow used to demonstrate queue and status behavior.",
    tags: ["scheduling", "workflow", "testing"],
    bullets: [
      "Built a fictional scheduling workflow with sample queue states",
      "Added deterministic tests for status transitions"
    ],
    skills: ["workflow design", "testing", "scheduling"],
    projects: ["Example Scheduling Tool"],
    bestFor: ["software", "full_stack", "it"],
    proof: ["Synthetic demo fixture"],
    isActive: true,
    resumePlacement: {
      section: "projects",
      heading: "Example Scheduling Tool",
      detail: "Workflow design, scheduling, testing",
      date: "Demo",
      order: 10
    }
  }),
  createResumeModule({
    id: "resume-example-retail",
    title: "Example Retail Associate",
    category: "experience",
    summary: "Synthetic customer-service experience for public resume demos.",
    tags: ["customer-service", "teamwork", "operations"],
    bullets: [
      "Assisted fictional customers during sample service scenarios",
      "Coordinated routine handoffs with a demo team"
    ],
    skills: ["communication", "teamwork", "operations"],
    bestFor: ["it", "other"],
    proof: ["Synthetic experience fixture"],
    isActive: true,
    resumePlacement: {
      section: "additional_experience",
      heading: "Example Retail Associate",
      detail: "Synthetic customer service and team operations",
      date: "Demo experience",
      order: 10
    }
  }),
  createResumeModule({
    id: "resume-sample-support",
    title: "Sample Technical Support Assistant",
    category: "experience",
    summary: "Synthetic support experience for troubleshooting and documentation demos.",
    tags: ["support", "documentation", "teamwork"],
    bullets: [
      "Triaged fictional help requests using sample troubleshooting steps",
      "Documented repeatable resolutions for demo scenarios"
    ],
    skills: ["communication", "troubleshooting", "documentation"],
    bestFor: ["it", "other"],
    proof: ["Synthetic experience fixture"],
    isActive: true,
    resumePlacement: {
      section: "additional_experience",
      heading: "Sample Technical Support Assistant",
      detail: "Synthetic troubleshooting and documentation",
      date: "Demo experience",
      order: 20
    }
  }),
  createResumeModule({
    id: "resume-example-university",
    title: "Example State University / Computer Science",
    category: "education",
    summary: "Synthetic computer science education fixture for public demos.",
    tags: ["computer-science", "software", "education"],
    bullets: [
      "Completed fictional coursework in software testing and data modeling",
      "Built classroom demo projects with documented requirements"
    ],
    skills: ["computer science", "software testing", "data modeling"],
    bestFor: ["software", "it", "full_stack"],
    proof: ["Synthetic education fixture"],
    isActive: true,
    resumePlacement: {
      section: "education",
      heading: "Example State University",
      detail: "B.S. Computer Science (synthetic fixture)",
      date: "Demo graduation",
      order: 10
    }
  }),
  createResumeModule({
    id: "resume-demo-skill-cluster",
    title: "Demo Development Toolkit",
    category: "skill_cluster",
    summary: "Synthetic skills cluster for deterministic matching demos.",
    tags: ["typescript", "git", "linux", "testing"],
    bullets: [
      "Used TypeScript and Git in fictional demo projects",
      "Worked with Linux and automated tests in sample workflows"
    ],
    skills: ["TypeScript", "Git", "Linux", "Testing"],
    bestFor: ["software", "full_stack", "it"],
    proof: ["Synthetic skills fixture"],
    isActive: true,
    resumePlacement: {
      section: "skills",
      heading: "Technical",
      detail: "TypeScript, Git, Linux, Testing",
      order: 10
    }
  }),
  createResumeModule({
    id: "resume-example-certification",
    title: "Example Security Fundamentals Certificate",
    category: "certification",
    summary: "Synthetic training credential used only for public fixture behavior.",
    tags: ["security-fundamentals", "training", "secure-coding"],
    bullets: [
      "Completed fictional security fundamentals training",
      "Practiced secure coding concepts in sample exercises"
    ],
    skills: ["security fundamentals", "secure coding"],
    bestFor: ["cybersecurity", "software", "it"],
    proof: ["Synthetic certification fixture"],
    isActive: true,
    resumePlacement: {
      section: "additional_experience",
      heading: "Example Security Fundamentals Certificate",
      detail: "Synthetic certification fixture",
      date: "Demo credential",
      order: 30
    }
  })
];

const REGISTRY_ONLY_NOTES =
  "Registry only — set a supported kind (greenhouse/lever/ashby/jobposting_jsonld/manual) and a public URL before running.";

const STARTER_MAX_RESULTS = 25;

const STARTER_GREENHOUSE_NOTE =
  "Starter pack — Greenhouse public API with job descriptions (content=true).";

const STARTER_LEVER_NOTE = "Starter pack — Lever public postings API.";

const STARTER_ASHBY_NOTE = "Starter pack — Ashby public job board API.";

const STARTER_GOVERNMENTJOBS_NOTE =
  "Public-sector board — first page of agency listings via GovernmentJobs listing endpoint.";

function starterGovernmentJobsSource(id: string, name: string, agency: string): JobSource {
  return {
    id,
    name,
    url: `https://www.governmentjobs.com/careers/${agency}`,
    kind: "governmentjobs",
    enabled: true,
    cadence: "manual",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    sourcePack: "core",
    adapterNotes: STARTER_GOVERNMENTJOBS_NOTE
  };
}

function starterGreenhouseSource(id: string, name: string, slug: string): JobSource {
  return {
    id,
    name,
    url: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`,
    kind: "greenhouse",
    enabled: true,
    cadence: "manual",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    sourcePack: "core",
    adapterNotes: STARTER_GREENHOUSE_NOTE
  };
}

function starterLeverSource(id: string, name: string, company: string): JobSource {
  return {
    id,
    name,
    url: `https://api.lever.co/v0/postings/${company}?mode=json`,
    kind: "lever",
    enabled: true,
    cadence: "manual",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    sourcePack: "core",
    adapterNotes: STARTER_LEVER_NOTE
  };
}

function starterAshbySource(id: string, name: string, org: string): JobSource {
  return {
    id,
    name,
    url: `https://api.ashbyhq.com/posting-api/job-board/${org}?includeCompensation=true`,
    kind: "ashby",
    enabled: true,
    cadence: "manual",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    sourcePack: "core",
    adapterNotes: STARTER_ASHBY_NOTE
  };
}

/** Enabled runnable sources merged into persisted state when missing. */
export const STARTER_JOB_SOURCE_IDS = [
  "source-netskope",
  "source-opswat",
  "source-spacex",
  "source-secureframe",
  "source-weride",
  "source-mechanical-orchard",
  "source-notion",
  "source-eliseai",
  "source-cohere",
  "source-radiant",
  "source-northrop-workday-cxs",
  "source-qualcomm-workday-cxs",
  "source-viasat-icims",
  "source-sd-county",
  "source-city-sandiego",
  "source-la-county",
  "source-orange-county"
] as const;

/** High-signal starter set — default pack when jobSourcePackMode is core */
export const CORE_JOB_SOURCE_IDS = STARTER_JOB_SOURCE_IDS.filter(
  (id) => id !== "source-qualcomm-workday-cxs" && id !== "source-viasat-icims"
);

export const seedJobSources: JobSource[] = [
  {
    id: "source-fixture-greenhouse",
    name: "Local Fixture Source",
    url: "/fixtures/sample-greenhouse.json",
    kind: "greenhouse",
    enabled: false,
    cadence: "manual",
    maxResults: 25,
    runStatus: "idle",
    adapterNotes:
      "Demo fixture — web only. Re-enable for offline testing without network fetches."
  },
  starterGreenhouseSource("source-netskope", "Netskope", "netskope"),
  starterGreenhouseSource("source-opswat", "OPSWAT", "opswat"),
  starterGreenhouseSource("source-spacex", "SpaceX", "spacex"),
  starterLeverSource("source-secureframe", "Secureframe", "secureframe"),
  starterLeverSource("source-weride", "WeRide", "weride"),
  starterLeverSource("source-mechanical-orchard", "Mechanical Orchard", "mechanicalorchard"),
  starterAshbySource("source-notion", "Notion", "notion"),
  starterAshbySource("source-eliseai", "EliseAI", "eliseai"),
  starterAshbySource("source-cohere", "Cohere", "cohere"),
  starterAshbySource("source-radiant", "Radiant Industries", "radiant"),
  {
    id: "source-northrop-workday-cxs",
    name: "Northrop Grumman — Workday CXS",
    url: NORTHROP_WORKDAY_CXS_URL,
    kind: "workday",
    enabled: true,
    cadence: "manual",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    sourcePack: "core",
    adapterNotes:
      "Starter pack — Northrop Workday CXS search endpoint (POST, paginated).",
    requestConfig: {
      method: "POST",
      bodyJson: {
        appliedFacets: {},
        limit: 20,
        offset: 0,
        searchText: ""
      },
      pagination: {
        mode: "workday_offset",
        limit: 20,
        maxPages: 3
      }
    }
  },
  {
    id: "source-qualcomm-workday-cxs",
    name: "Qualcomm — Workday CXS",
    url: QUALCOMM_WORKDAY_CXS_URL,
    kind: "workday",
    enabled: false,
    cadence: "manual",
    sourcePack: "full",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    adapterNotes:
      "Starter pack — Qualcomm Workday CXS search endpoint (POST, paginated). Live POST may return zero postings until the site path is re-verified in DevTools.",
    requestConfig: {
      method: "POST",
      bodyJson: {
        appliedFacets: {},
        limit: 20,
        offset: 0,
        searchText: ""
      },
      pagination: {
        mode: "workday_offset",
        limit: 20,
        maxPages: 3
      }
    }
  },
  {
    id: "source-viasat-icims",
    name: "Viasat — iCIMS",
    url: "https://careers-viasat.icims.com/jobs/search?ss=1&in_iframe=1",
    kind: "icims",
    enabled: false,
    cadence: "manual",
    sourcePack: "full",
    maxResults: STARTER_MAX_RESULTS,
    runStatus: "idle",
    adapterNotes:
      "Starter pack — Viasat iCIMS search listing (first page). Live fetch may redirect; test before Run Due."
  },
  starterGovernmentJobsSource("source-sd-county", "County of San Diego", "sdcounty"),
  starterGovernmentJobsSource("source-city-sandiego", "City of San Diego", "sandiego"),
  starterGovernmentJobsSource("source-la-county", "Los Angeles County", "lacounty"),
  starterGovernmentJobsSource("source-orange-county", "Orange County", "oc"),
  {
    id: "source-camp-pendleton-mccs",
    name: "Camp Pendleton — MCCS Careers",
    url: "https://careers.usmc-mccs.org/",
    kind: "company_careers",
    enabled: false,
    cadence: "manual",
    notes:
      "MCCS civilian jobs — filter to MCB Camp Pendleton in their portal. Use Quick paste until an MCCS adapter exists.",
    adapterNotes:
      "Registry bookmark — careers.usmc-mccs.org is not adapter-supported yet."
  },
  {
    id: "source-microsoft",
    name: "Microsoft Careers",
    url: "https://careers.microsoft.com/",
    kind: "company_careers",
    enabled: false,
    cadence: "manual",
    adapterNotes: REGISTRY_ONLY_NOTES
  },
  {
    id: "source-northrop",
    name: "Northrop Grumman Careers",
    url: "https://jobs.northropgrumman.com/",
    kind: "company_careers",
    enabled: false,
    cadence: "manual",
    adapterNotes: REGISTRY_ONLY_NOTES
  },
  {
    id: "source-viasat",
    name: "Viasat Careers",
    url: "https://careers.viasat.com/",
    kind: "company_careers",
    enabled: false,
    cadence: "manual",
    adapterNotes: REGISTRY_ONLY_NOTES
  },
  {
    id: "source-qualcomm",
    name: "Qualcomm Careers",
    url: "https://careers.qualcomm.com/",
    kind: "company_careers",
    enabled: false,
    cadence: "manual",
    adapterNotes: REGISTRY_ONLY_NOTES
  },
  {
    id: "source-county-jobs",
    name: "County Jobs",
    url: "https://example.com/county-jobs",
    kind: "manual",
    enabled: false,
    cadence: "manual",
    adapterNotes: "Paste a public JSON URL before running."
  },
  {
    id: "source-manual",
    name: "Generic Manual Source",
    url: "manual://paste",
    kind: "manual",
    enabled: false,
    cadence: "manual",
    notes: "Use Candidate Intake for pasted postings.",
    adapterNotes: "Set a public JSON URL to run as manual adapter."
  }
];

const sampleCandidate = createJobCandidate(
  {
    company: "Example Software Co",
    roleTitle: "Software Engineer — Security",
    sourceUrl: "https://example.com/jobs/security-engineer",
    location: "Remote",
    description:
      "Seeking software engineer with TypeScript, Git, Linux, testing, documentation, and security fundamentals experience.",
    roleType: "cybersecurity",
    sourceId: "source-manual",
    origin: "manual"
  },
  seedResumeModules,
  "saved"
);

sampleCandidate.id = "candidate-example-security";

export const seedJobCandidates: JobCandidate[] = [sampleCandidate];

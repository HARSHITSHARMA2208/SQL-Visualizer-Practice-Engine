# SQL Visualizer

An interactive, full-stack SQL learning and visualization platform. Write SQL queries and instantly see how they work — from entity-relationship diagrams to step-by-step execution pipelines, performance warnings, and an AI-powered SQL assistant.

[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-Express-339933?logo=node.js&logoColor=white)](https://expressjs.com/)
[![D3.js](https://img.shields.io/badge/D3.js-v7-F9A03C?logo=d3.js&logoColor=white)](https://d3js.org/)
[![Gemini](https://img.shields.io/badge/Gemini-Flash-4285F4?logo=google&logoColor=white)](https://ai.google.dev/)
[![Supabase](https://img.shields.io/badge/Auth-Supabase-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![Vercel](https://img.shields.io/badge/Deployed%20on-Vercel-000000?logo=vercel&logoColor=white)](https://vercel.com/)

---

## Screenshots

### Execution Pipeline — step-by-step query breakdown
![Execution Pipeline](screenshots/02_pipeline.png)

### ERD Diagram — visual table relationships
![ERD Diagram](screenshots/03_erd.png)

### SQL Lab — structured practice with chapters and levels
![SQL Lab](screenshots/05_lab.png)

### AI SQL Assistant — Gemini-powered chatbot
![SQL Assistant Chatbot](screenshots/06_chatbot.png)

---

## Features

### 1. Real-Time SQL Parsing
Paste or type any SQL query and hit **Parse** — the backend uses [node-sql-parser](https://github.com/taozhi8833998/node-sql-parser) (MySQL dialect) to parse and decompose the query instantly, no database required.

### 2. ERD Diagram (D3.js)
Generates an interactive entity-relationship graph showing:
- Tables and their aliases
- JOIN relationships with ON conditions rendered on hover
- CTEs displayed as distinct nodes linked to their source tables
- Subqueries identified and connected to their parent
- Zoom, pan, and reset controls

### 3. Execution Pipeline Visualizer
Breaks the query into ordered execution stages:
`FROM → JOIN → WHERE → GROUP BY → HAVING → WINDOW → SELECT → ORDER BY → LIMIT`

Each stage shows the exact clause content so learners can trace exactly how a query is processed by the database engine.

### 4. Aggregate & Window Function Breakdown
Detects and displays:
- **Aggregate functions** (SUM, COUNT, AVG, MIN, MAX) — colour-coded badges with their arguments and aliases
- **Window functions** (ROW_NUMBER, RANK, LAG, LEAD, etc.) — with PARTITION BY and ORDER BY columns listed

### 5. Performance Advisor
Analyses query structure and flags potential performance issues ranked by severity:

| Level | Example issues detected |
|-------|------------------------|
| **Critical** | Correlated subqueries, CROSS JOINs / missing ON clauses |
| **High** | NOT IN with subquery, leading-wildcard LIKE, 3+ table JOIN chains |
| **Medium** | Window functions without indexes, ORDER BY without LIMIT, SELECT DISTINCT |
| **Low** | SELECT *, single CTEs |

Each finding includes the concept explanation and an actionable fix tip.

### 6. Complexity Score
Instant complexity meter (Low / Medium / High) based on join count, aggregations, subqueries, and table count — shown in the right panel on every parse.

### 7. CSV Upload & Live Execution
Upload one or more CSV files, which are loaded into an in-memory SQLite database (Node's built-in `node:sqlite`). Then write and execute queries against your own data — results appear in a scrollable table with query plan output.

### 8. SQL Practice Lab (7 Chapters × multiple levels)
A structured, LeetCode-style SQL curriculum, auto-graded by running both your query and a reference query against a fresh in-memory SQLite database and diffing the results:
- **Chapter 1: SQL Foundations** — SELECT, WHERE, DISTINCT, IN, BETWEEN, LIKE, NULL, ORDER BY, LIMIT (20 exercises)
- **Chapter 2: Aggregations & Grouping** — COUNT, SUM, AVG, GROUP BY, HAVING (23 exercises)
- **Chapter 3: JOINs & Relationships** — keys, INNER/LEFT JOIN, join fan-out (25 exercises)
- **Chapter 4: Subqueries & CTEs** — IN, EXISTS, WITH (25 exercises)
- **Chapter 5: Window Functions** — OVER, PARTITION BY, RANK/DENSE_RANK/ROW_NUMBER (25 exercises, order-sensitive grading)
- Chapters 6 (Query Optimization) and 7 (Advanced Patterns) are on the roadmap, not yet available

118 auto-graded exercises across the first 5 chapters. Each has a problem description, schema overview, hint system, instant row-level diff feedback, and an example expected output. Progress is saved locally and, when signed in, synced to Supabase.

### 9. AI SQL Assistant
Floating chatbot powered by **Google Gemini Flash** (`gemini-flash-latest`, always tracks Google's current Flash release):
- Ask any SQL question — concepts, syntax, debugging
- Multi-turn conversation with history
- SQL code rendered in syntax-highlighted blocks
- Available on both Visualizer and SQL Lab pages
- **Exercise-aware in the SQL Lab**: while an exercise is open, the assistant knows its description, hint, and schema, so questions like "how do I solve this?" or a bare doubt work without pasting the exercise back in. It's prompted to guide you toward the answer rather than hand over a finished query, and it's never given the official reference solution.

### 10. Sign-In & Progress Sync
Optional email sign-in via **Supabase Auth**. Signed-in users get their Practice Lab progress (completed exercises per chapter) persisted to a `user_progress` table and restored across devices/sessions; without sign-in, the Lab still works fully using local state.

### 11. Light / Dark Theme
Toggle between light and dark themes from the top nav; the choice is remembered in `localStorage` and applied across both the Visualizer and SQL Lab.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18, Vite 5, D3.js v7 |
| SQL Editor | CodeMirror 6 (`@codemirror/lang-sql`) |
| Auth | Supabase Auth (`@supabase/supabase-js`) |
| Backend | Node.js, Express |
| SQL Parsing | node-sql-parser (MySQL dialect) |
| Data Handling | `node:sqlite` (in-memory), `csv-parse`, `multer` |
| AI Assistant | Google Gemini Flash (`gemini-flash-latest`) via REST API |
| Deployment | Vercel (serverless Node function + static frontend) |

---

## Project Structure

```
SQL-Visualizer/
├── frontend/                 # React + Vite app
│   ├── src/
│   │   ├── App.jsx           # Main visualizer (ERD, pipeline, performance)
│   │   ├── Practice.jsx      # SQL Lab / practice page
│   │   ├── ChatBot.jsx       # Floating AI assistant widget
│   │   ├── SqlEditor.jsx     # CodeMirror SQL editor component
│   │   ├── AuthContext.jsx   # Supabase auth session state
│   │   ├── AuthModal.jsx     # Sign-in / sign-up modal
│   │   ├── ThemeContext.jsx  # Light/dark theme provider
│   │   ├── supabase.js       # Supabase client init
│   │   └── styles.css        # Theme-aware CSS (light + dark)
│   ├── vite.config.js
│   └── package.json
├── api/
│   └── index.js               # Express app — the only backend that matters,
│                               # both local entry (via server.js) and the
│                               # Vercel serverless function
├── server.js                  # Local dev entry point (`node server.js`, port 8000)
├── _local_server/              # Legacy Python/FastAPI backend — unused, do not edit
├── sample_data/
│   ├── customers.csv
│   └── orders.csv
├── screenshots/                # README images
└── vercel.json                 # Vercel build + routing config
```

---

## Getting Started (Local Development)

### Prerequisites
- Node.js 22+ (backend uses the built-in `node:sqlite` module, which requires a recent Node version)

### 1. Install backend dependencies
```bash
npm install
```

### 2. Install frontend dependencies
```bash
cd frontend
npm install
```

### 3. Set your Gemini API key
```bash
# Windows (PowerShell)
$env:GEMINI_API_KEY = "your_key_here"

# macOS / Linux
export GEMINI_API_KEY="your_key_here"
```

Get a free key at [Google AI Studio](https://aistudio.google.com/app/apikey).

### 4. (Optional) Set your Supabase credentials
Sign-in and cross-device progress sync are optional — the app works fully without them. To enable them, add to `frontend/.env`:
```bash
VITE_SUPABASE_URL=your_supabase_project_url
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
```

### 5. Start the backend
```bash
node server.js
# or, from the repo root: npm run dev
```
Runs on [http://localhost:8000](http://localhost:8000).

### 6. Start the frontend
```bash
cd frontend
npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

> The Vite dev server proxies all `/api` requests to `localhost:8000` automatically.

---

## Deploying to Vercel

### Step 1 — Push to GitHub
```bash
git init
git remote add origin https://github.com/YOUR_USERNAME/SQL-Visulaizer.git
git add .
git commit -m "initial commit"
git push -u origin main
```

### Step 2 — Import in Vercel
1. Go to [vercel.com](https://vercel.com) → **Add New Project**
2. Import your GitHub repository
3. Vercel auto-detects `vercel.json` — no framework preset needed

### Step 3 — Set Environment Variables
In your Vercel project → **Settings** → **Environment Variables**:

| Variable | Value |
|----------|-------|
| `GEMINI_API_KEY` | Your Google Gemini API key |
| `VITE_SUPABASE_URL` | Your Supabase project URL (optional — omit to disable sign-in) |
| `VITE_SUPABASE_ANON_KEY` | Your Supabase anon/public key (optional) |

### Step 4 — Deploy
Click **Deploy**. Vercel will:
- Run `cd frontend && npm install && npm run build` to build the React app
- Serve `frontend/dist/` as the static frontend
- Route all `/api/*` requests to `api/index.js` (Node.js serverless function, see `vercel.json`)

> **Note on sessions:** Vercel serverless functions are stateless. CSV upload and query execution work within a single warm container invocation but do not persist across cold starts. SQL parsing, practice grading, complexity analysis, and the AI assistant are fully stateless and work perfectly on Vercel.

---

## Sample Queries to Try

```sql
-- JOIN with aggregation
SELECT c.customer_name, SUM(o.amount)
FROM customers c
JOIN orders o ON c.customer_id = o.customer_id
GROUP BY c.customer_name

-- CTE example
WITH high_value AS (
  SELECT customer_id, SUM(amount) AS total
  FROM orders
  GROUP BY customer_id
  HAVING total > 500
)
SELECT c.customer_name, h.total
FROM customers c
JOIN high_value h ON c.customer_id = h.customer_id
ORDER BY h.total DESC

-- Window function
SELECT name, salary, department,
  RANK() OVER (PARTITION BY department ORDER BY salary DESC) AS dept_rank
FROM employees
```

---

## License

MIT

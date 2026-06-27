# SQL Visualizer

An interactive, full-stack SQL learning and visualization platform. Write SQL queries and instantly see how they work — from entity-relationship diagrams to step-by-step execution pipelines, performance warnings, and an AI-powered SQL assistant.

[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.95+-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![D3.js](https://img.shields.io/badge/D3.js-v7-F9A03C?logo=d3.js&logoColor=white)](https://d3js.org/)
[![Gemini](https://img.shields.io/badge/Gemini-1.5%20Flash-4285F4?logo=google&logoColor=white)](https://ai.google.dev/)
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
Paste or type any SQL query and hit **Parse** — the backend uses [sqlglot](https://github.com/tobymao/sqlglot) to parse and decompose the query instantly, no database required.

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
Upload one or more CSV files, which are loaded into an in-memory SQLite database. Then write and execute queries against your own data — results appear in a scrollable table with query plan output.

### 8. SQL Practice Lab (8 Chapters × multiple levels)
A structured, LeetCode-style SQL curriculum built in:
- **Chapter 1: SQL Foundations** — SELECT, WHERE, DISTINCT, IN, BETWEEN, LIKE, NULL, ORDER BY, LIMIT (20 exercises across 6 levels, auto-graded)
- Chapter placeholders for JOINs, Aggregations, Subqueries & CTEs, Window Functions, Query Optimization, and Advanced Patterns

Each exercise has:
- A clear problem description
- Schema overview
- Hint system
- Instant auto-grading with row-level diff feedback
- Example expected output

### 9. AI SQL Assistant
Floating chatbot powered by **Google Gemini 1.5 Flash**:
- Ask any SQL question — concepts, syntax, debugging
- Multi-turn conversation with history
- SQL code rendered in syntax-highlighted blocks
- Available on both Visualizer and SQL Lab pages

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18, Vite 5, D3.js v7 |
| SQL Editor | CodeMirror 6 (`@codemirror/lang-sql`) |
| Backend | FastAPI (Python), Uvicorn |
| SQL Parsing | sqlglot 30.x |
| Data Handling | pandas, SQLite (in-memory + file) |
| AI Assistant | Google Gemini 1.5 Flash via REST API |
| HTTP Client | httpx (async) |
| Deployment | Vercel (serverless Python + static frontend) |

---

## Project Structure

```
SQL-Visualizer/
├── frontend/               # React + Vite app
│   ├── src/
│   │   ├── App.jsx         # Main visualizer (ERD, pipeline, performance)
│   │   ├── Practice.jsx    # SQL Lab / practice page
│   │   ├── ChatBot.jsx     # Floating AI assistant widget
│   │   ├── SqlEditor.jsx   # CodeMirror SQL editor component
│   │   └── styles.css      # Full dark-theme CSS
│   ├── vite.config.js
│   └── package.json
├── _local_server/          # Local FastAPI server (dev only — not deployed)
│   └── app/
│       └── main.py
├── api/
│   └── index.py            # Vercel serverless entry point (same API)
├── sample_data/
│   ├── customers.csv
│   └── orders.csv
├── screenshots/            # README images
├── vercel.json             # Vercel build + routing config
└── requirements.txt        # Python dependencies
```

---

## Getting Started (Local Development)

### Prerequisites
- Node.js 18+
- Python 3.9+

### 1. Install frontend dependencies
```bash
cd frontend
npm install
```

### 2. Install backend dependencies
```bash
pip install fastapi uvicorn sqlglot pandas python-multipart httpx
```

### 3. Set your Gemini API key
```bash
# Windows (PowerShell)
$env:GEMINI_API_KEY = "your_key_here"

# macOS / Linux
export GEMINI_API_KEY="your_key_here"
```

Get a free key at [Google AI Studio](https://aistudio.google.com/app/apikey).

### 4. Start the backend
```bash
cd _local_server
uvicorn app.main:app --reload --port 8000
```

### 5. Start the frontend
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

### Step 4 — Deploy
Click **Deploy**. Vercel will:
- Run `cd frontend && npm install && npm run build` to build the React app
- Serve `frontend/dist/` as the static frontend
- Route all `/api/*` requests to `api/index.py` (FastAPI serverless function)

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

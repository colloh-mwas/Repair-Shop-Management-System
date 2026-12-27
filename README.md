# FixDesk — Repair Shop & Job Card Management System

A full-stack repair ticket and job card management platform built with vanilla HTML, CSS, and JavaScript, Node.js + Express 5, and MySQL 8.0+.

## Features

- **Staff Kanban Board, Table & Collected Views:** Drag-and-drop job cards across **Received → Diagnosing → Repairing → Ready**, plus mobile-friendly move buttons and a **Collected** archive view.
- **Public SaaS Customer Lookup (`track.html`):** Customers enter their `ticket_code` (or open `/track/FXD-2026-0002`) to view a live 4-step progress tracker, public shop updates, estimated completion, and itemized cost breakdown.
- **Privacy-Safe Public API:** `GET /api/public/track/:ticketCode` masks customer names (`"Brian O."`), hides phone numbers, emails, and internal notes, filters timeline events to `is_public = 1`, and applies in-memory rate limiting.
- **Itemized Parts & Auto-Calculated Totals:** Adding or removing parts inside a job card atomically recalculates `job_cards.parts_cost` via MySQL transactions; `total_cost` is computed by a MySQL 8 `STORED` generated column (`parts_cost + labor_cost`).
- **SLA Past-Estimate Alerting:** Highlights open tickets past `estimated_completion` with a top alert banner and one-click filter.
- **Search, Filters, CSV Export & Dark Mode:** Filter by device type, priority, technician, and status; export filtered tickets with formula-injection-safe CSV formatting; track staff updates via `X-Actor`.

## Tech Stack

- **Frontend:** HTML5, CSS3 (custom properties), Vanilla JavaScript
- **Backend:** Node.js, Express 5, `mysql2`, `cors`, `dotenv`, `helmet`, `morgan`
- **Database:** MySQL 8.0+

## Project Structure

```text
fixdesk-system/
├── database/
│   ├── schema.sql          # job_cards, job_parts, job_status_history, views & seed data
│   └── queries.sql         # Operational & analytical SQL reference queries
├── public/
│   ├── index.html          # Staff Kanban board, table, parts editor & ticket modal
│   └── track.html          # Public SaaS customer ticket lookup portal
├── screenshots/            # Add app screenshots here before pushing
├── .env.example
├── .gitignore
├── package.json
├── README.md
└── server.js
```

## Setup & Installation

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Initialize MySQL database:**
   Run `database/schema.sql` in MySQL Workbench or via CLI:
   ```bash
   mysql -u root -p < database/schema.sql
   ```

3. **Configure `.env`:**
   Copy `.env.example` to `.env` and fill in your database credentials:
   ```env
   NODE_ENV=development
   PORT=5000
   APP_BASE_URL=http://localhost:5000
   CURRENCY_CODE=KES
   DB_HOST=127.0.0.1
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=your_mysql_password
   DB_NAME=fixdesk_db
   DB_POOL_LIMIT=10
   CORS_ORIGINS=http://localhost:5000,http://localhost:5500,[http://127.0.0.1:5500](http://127.0.0.1:5500),http://localhost:3000,null
   ```

4. **Start the server:**
   ```bash
   npm run dev
   ```
   - Staff Board: `http://localhost:5000`
   - Public Customer Lookup: `http://localhost:5000/track` (or `/track/FXD-2026-0002`)
   - Health Check: `http://localhost:5000/api/health`

   *(VS Code Live Server on `127.0.0.1:5500` is supported automatically—both pages target `http://localhost:5000/api`.)*

## API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server & DB health check |
| `GET` | `/api/public/track/:ticketCode` | Privacy-safe public customer lookup |
| `GET` | `/api/jobs/stats` | Board KPIs, device rollup & technicians |
| `GET` | `/api/jobs/export` | Export filtered job cards to CSV |
| `GET` | `/api/jobs/ticket/:ticketCode` | Staff ticket lookup by code |
| `GET` | `/api/jobs` | List job cards with filters & sorting |
| `GET` | `/api/jobs/:id` | Full ticket details, parts & timeline |
| `POST` | `/api/jobs` | Create a new job card |
| `PATCH` | `/api/jobs/:id` | Edit job card fields (use `/status` for stage) |
| `PATCH` | `/api/jobs/:id/status` | Move stage & log history entry |
| `POST` | `/api/jobs/:id/notes` | Post public or internal note |
| `POST` | `/api/jobs/:id/parts` | Add itemized part & recalculate `parts_cost` |
| `DELETE` | `/api/jobs/:id/parts/:partId` | Remove part & recalculate `parts_cost` |
| `DELETE` | `/api/jobs/:id` | Delete job card |

## Screenshots

Add screenshots inside `screenshots/` and uncomment/update the paths below:

```markdown
![Workshop Staff Dashboard](screenshots/dashboard.png)
![FixDesk Public Customer Lookup](screenshots/track.png)
![Add New Jobs Modal](screenshots/new-job-modal.png)
```










lets proceed to project 4, Day 4: Landlord & Rental Unit Manager
- Backend: units (house no, rent amount, status), tenants, and payments (month, amount paid, payment ref, balance carried forward).
- Frontend: Color-coded apartment grid (Paid, Partial, Arrears), monthly rent collection dashboard, and a clean printable rent receipt.
- Portfolio Flex: Real-time calculation of total expected vs. collected rent for the current month.
 this time lets try a different fullstack suggest the stack and lets get building
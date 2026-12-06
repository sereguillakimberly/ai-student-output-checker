
require("dotenv").config();

const express = require("express");
const multer = require("multer");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");
const { GoogleGenAI } = require("@google/genai");
const path = require("path");

const app = express();

if (process.env.RENDER && !process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET is required. Set a long random secret in Render environment variables.");
}

if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing from .env");
}

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

app.use(express.json({ limit: "1mb" }));

// Persistent teacher accounts and sessions (Render PostgreSQL).
const pool = process.env.DATABASE_URL
    ? new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.PGSSL === "false" ? false : { rejectUnauthorized: false }
    })
    : null;

app.set("trust proxy", 1);
app.use(session({
    name: "student_checker_session",
    secret: process.env.SESSION_SECRET || "development-only-change-this-secret",
    resave: false,
    saveUninitialized: false,
    ...(pool ? { store: new PgSession({ pool, tableName: "user_sessions", createTableIfMissing: true }) } : {}),
    cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" || process.env.RENDER === "true",
        sameSite: "lax",
        maxAge: 8 * 60 * 60 * 1000
    }
}));

async function ensureAuthDatabase() {
    if (!pool) throw new Error("Teacher sign-in is not configured yet. Add DATABASE_URL in Render environment variables.");
    await pool.query(`
        CREATE TABLE IF NOT EXISTS teacher_users (
            id BIGSERIAL PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
}

function requireAuth(req, res, next) {
    if (req.session && req.session.user) return next();
    if (req.path.startsWith("/api/")) {
        return res.status(401).json({ error: "Please sign in to continue." });
    }
    return res.redirect("/login");
}

app.get("/login", (req, res) => {
    if (req.session.user) return res.redirect("/");
    res.sendFile(path.join(__dirname, "public", "login.html"));
});
app.get("/register", (req, res) => {
    if (req.session.user) return res.redirect("/");
    res.sendFile(path.join(__dirname, "public", "login.html"));
});
app.get("/", requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.get("/index.html", requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false });

app.post("/api/register", authLimiter, async (req, res) => {
    try {
        await ensureAuthDatabase();
        const email = String(req.body.email || "").trim().toLowerCase();
        const password = String(req.body.password || "");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
            return res.status(400).json({ error: "Enter a valid email address." });
        }
        if (password.length < 10 || password.length > 128) {
            return res.status(400).json({ error: "Password must be 10 to 128 characters long." });
        }
        const passwordHash = await bcrypt.hash(password, 12);
        const result = await pool.query(
            "INSERT INTO teacher_users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
            [email, passwordHash]
        );
        await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
        req.session.user = { id: result.rows[0].id, email: result.rows[0].email };
        return req.session.save(err => {
            if (err) return res.status(500).json({ error: "Account created, but sign-in could not be started. Please sign in." });
            res.status(201).json({ message: "Account created.", user: req.session.user });
        });
    } catch (error) {
        if (error.code === "23505") return res.status(409).json({ error: "An account with this email already exists. Please sign in instead." });
        console.error("Registration error:", error.message);
        res.status(503).json({ error: error.message.includes("DATABASE_URL") ? error.message : "Could not create your account. Please try again." });
    }
});

app.post("/api/login", authLimiter, async (req, res) => {
    try {
        await ensureAuthDatabase();
        const email = String(req.body.email || "").trim().toLowerCase();
        const password = String(req.body.password || "");
        const result = await pool.query(
            "SELECT id, email, password_hash FROM teacher_users WHERE email = $1",
            [email]
        );
        const user = result.rows[0];
        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).json({ error: "Incorrect email or password." });
        }
        await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
        req.session.user = { id: user.id, email: user.email };
        req.session.save(err => {
            if (err) return res.status(500).json({ error: "Could not start your session. Please try again." });
            res.json({ message: "Signed in.", user: req.session.user });
        });
    } catch (error) {
        console.error("Login error:", error.message);
        res.status(503).json({ error: error.message.includes("DATABASE_URL") ? error.message : "Sign-in is temporarily unavailable. Please try again." });
    }
});

app.get("/api/me", requireAuth, (req, res) => {
    res.json({ user: req.session.user });
});

app.post("/api/logout", requireAuth, (req, res) => {
    req.session.destroy(err => {
        if (err) return res.status(500).json({ error: "Could not sign out. Please try again." });
        res.clearCookie("student_checker_session", {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" || process.env.RENDER === "true",
            sameSite: "lax"
        });
        res.json({ message: "Signed out." });
    });
});

// Only expose public login assets without a session. The main app is served above.
app.use(express.static(path.join(__dirname, "public"), { index: false }));

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = [
            "image/jpeg",
            "image/png",
            "image/webp"
        ];

        if (allowed.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error("Upload JPG, PNG, or WEBP images only."));
        }
    }
});

const defaultRubrics = {
    slogan: [
        { name: "Topic Relevance", weight: 30 },
        { name: "Creativity and Originality", weight: 25 },
        { name: "Clarity of Message", weight: 25 },
        { name: "Impact and Memorability", weight: 20 }
    ],

    infographic: [
        { name: "Accuracy of Information", weight: 25 },
        { name: "Organization of Content", weight: 20 },
        { name: "Visual Presentation", weight: 20 },
        { name: "Readability", weight: 20 },
        { name: "Creativity", weight: 15 }
    ],

    poster: [
        { name: "Message and Topic Relevance", weight: 25 },
        { name: "Visual Design and Layout", weight: 25 },
        { name: "Readability and Typography", weight: 20 },
        { name: "Creativity and Originality", weight: 15 },
        { name: "Visual Impact and Audience Appeal", weight: 15 }
    ],

    essay: [
        { name: "Thesis and Main Idea", weight: 25 },
        { name: "Organization and Coherence", weight: 20 },
        { name: "Supporting Details", weight: 25 },
        { name: "Grammar and Mechanics", weight: 15 },
        { name: "Relevance and Depth", weight: 15 }
    ]
};

const resultSchema = {
    type: "object",
    properties: {
        criteria: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    score: {
                        type: "integer",
                        minimum: 1,
                        maximum: 4
                    },
                    explanation: { type: "string" }
                },
                required: ["name", "score", "explanation"],
                additionalProperties: false
            }
        },
        strengths: {
            type: "array",
            items: { type: "string" }
        },
        improvements: {
            type: "array",
            items: { type: "string" }
        },
        overall_feedback: { type: "string" },
        suggested_revision: { type: "string" }
    },
    required: [
        "criteria",
        "strengths",
        "improvements",
        "overall_feedback",
        "suggested_revision"
    ],
    additionalProperties: false
};

// Convert rubric ratings into percentages.
const ratingValues = {
    4: 100,
    3: 85,
    2: 75,
    1: 60
};

app.post("/evaluate", requireAuth, upload.single("image"), async (req, res) => {
    try {
        const {
            teacher,
            student,
            section,
            gradeLevel,
            subject,
            topic,
            type,
            submission
        } = req.body;

        if (
            !student || !section || !gradeLevel ||
            !subject || !topic || !type
        ) {
            return res.status(400).json({
                error: "Please complete all required student and activity information."
            });
        }

        if (!["slogan", "essay", "infographic", "poster"].includes(type)) {
            return res.status(400).json({
                error: "Invalid output type."
            });
        }

        const imageOutput = ["infographic", "poster"].includes(type);

        if (imageOutput && !req.file) {
            return res.status(400).json({
                error: "Please upload an infographic image."
            });
        }

        if (!imageOutput && (!submission || !submission.trim())) {
            return res.status(400).json({
                error: "Please provide the student's written output."
            });
        }

        let rubric;

        try {
            rubric = JSON.parse(req.body.rubric || "");
        } catch {
            return res.status(400).json({
                error: "Invalid rubric format."
            });
        }

        if (!Array.isArray(rubric) ||
            rubric.length < 2 || rubric.length > 10) {
            return res.status(400).json({
                error: "A rubric must contain 2 to 10 criteria."
            });
        }

        const totalWeight = rubric.reduce(
            (sum, item) => sum + Number(item.weight), 0
        );

        if (
            rubric.some(item =>
                typeof item.name !== "string" ||
                !item.name.trim() ||
                !Number.isFinite(item.weight) ||
                item.weight <= 0
            ) ||
            Math.abs(totalWeight - 100) > 0.01
        ) {
            return res.status(400).json({
                error: "Rubric weights must be positive and total exactly 100%."
            });
        }

        const rubricDescription = rubric.map(
            (item, index) =>
                `${index + 1}. ${item.name} (${item.weight}%)`
        ).join("\n");

        const instructions = `
You are a professional educational assessment assistant.

Evaluate the student's ${type}.

GRADE LEVEL: ${gradeLevel}
SUBJECT: ${subject}
ASSIGNED TOPIC: ${topic}

TEACHER: ${teacher || "Teacher"}

RUBRIC:
${rubricDescription}

SCORING LEVELS:
4 = Excellent
3 = Proficient
2 = Developing
1 = Beginning

ASSESSMENT RULES:

1. Adapt expectations to the selected grade level.
2. Evaluate the actual submitted work.
3. Use exactly the rubric criteria provided.
4. Return exactly ${rubric.length} criterion scores.
5. Give a score from 1 to 4 for each criterion.
6. Explain each score using evidence from the work.
7. Be constructive, objective, and age-appropriate.
8. Do not invent information or claim external plagiarism checks.
9. Do not penalize a student for characteristics unrelated to
   the learning objectives.
10. For infographics, evaluate visible information, design,
    organization, readability, and communication.
11. For posters, evaluate the main message, relevance to the topic,
    visual hierarchy, layout, typography, readability, creativity,
    and how effectively the design communicates with its audience.
12. If an image or written submission is unreadable or incomplete,
    explain the limitation and avoid pretending to assess missing content.
13. Suggested revisions must preserve the student's own ideas.
14. Do not provide a perfect score without sufficient evidence.
`;

        const content = [{ text: instructions }];

        if (imageOutput) {
            const imageBase64 =
                req.file.buffer.toString("base64");

            content.push({
                inlineData: {
                    mimeType: req.file.mimetype,
                    data: imageBase64
                }
            });
        } else {
            content.push({
                text: "STUDENT SUBMISSION:\n" + submission
            });
        }

        const response = await ai.models.generateContent({
            model: MODEL,
            contents: [{ role: "user", parts: content }],
            config: {
                responseMimeType: "application/json",
                responseSchema: resultSchema,
            }
        });

        if (!response.text) {
            throw new Error("No AI assessment was returned.");
        }

        const result = JSON.parse(response.text);

        if (
            result.criteria.length !== rubric.length ||
            result.criteria.some((item, index) =>
                item.name !== rubric[index].name ||
                !Number.isInteger(item.score) ||
                item.score < 1 || item.score > 4
            )
        ) {
            throw new Error("AI returned an invalid rubric assessment.");
        }

        // Weighted score calculation.
        const weightedScore = result.criteria.reduce(
            (sum, item, index) => {
                const rating = ratingValues[item.score];
                return sum +
                    rating * (rubric[index].weight / 100);
            },
            0
        );

        const percentage = Math.round(weightedScore * 100) / 100;

        let performance;

        if (percentage >= 90) {
            performance = "Outstanding";
        } else if (percentage >= 85) {
            performance = "Very Satisfactory";
        } else if (percentage >= 80) {
            performance = "Satisfactory";
        } else if (percentage >= 75) {
            performance = "Fairly Satisfactory";
        } else {
            performance = "Needs Improvement";
        }

        res.json({
            teacher: teacher || "Not specified",
            student,
            section,
            gradeLevel,
            subject,
            topic,
            type,
            rubric,
            percentage,
            performance,
            ...result
        });

    } catch (error) {
        // Log useful diagnostics on the server, but never log the API key.
        console.error("AI evaluation error:", {
            message: error.message,
            status: error.status || error.statusCode || null,
            code: error.code || null,
            type: error.type || null,
            requestId: error.request_id || error.headers?.["x-request-id"] || null
        });

        const status = error.status || error.statusCode;
        let message = "The AI evaluation could not be completed. Please try again.";

        if (status === 401) {
            message = "Gemini authentication failed. Check that GEMINI_API_KEY is valid and correctly configured in your hosting environment.";
        } else if (status === 403) {
            message = "Gemini denied this request. Check your Google AI Studio API key and model access.";
        } else if (status === 429) {
            message = "Gemini free-tier limit reached. Wait for the quota to reset, reduce request frequency, or check your Google AI Studio API limits.";
        } else if (status === 400) {
            message = "Gemini rejected the evaluation request. Check the submitted content and request configuration.";
        } else if (status === 404) {
            message = "The requested Gemini model was not found. Check GEMINI_MODEL and the models available to your API key.";
        } else if (!status && (error.code === "ENOTFOUND" || error.code === "ECONNRESET" || error.code === "ETIMEDOUT")) {
            message = "The server could not connect to Gemini. Check the hosting service's internet connection and try again.";
        } else if (error.message === "No AI assessment was returned." ||
                   error.message === "AI returned an invalid rubric assessment.") {
            message = error.message;
        }

        res.status(500).json({
            error: message,
            requestId: error.request_id || null
        });
    }
});

app.use((err, req, res, next) => {
    console.error("Request processing error:", err.message);

    res.status(400).json({
        error: err.message || "Invalid request."
    });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`AI Student Output Checker: http://localhost:${PORT}`);
});

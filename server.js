
require("dotenv").config();

const express = require("express");
const multer = require("multer");
const { GoogleGenAI } = require("@google/genai");
const { createClient } = require("@supabase/supabase-js");
const path = require("path");

const app = express();

if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing from .env");
}

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";

// Secondary provider: Groq Qwen supports text + image inputs and strict JSON output.
async function generateGroqAssessment({ instructions, imageFile, resultSchema }) {
    if (!GROQ_API_KEY) {
        const error = new Error("The backup AI provider is not configured. Add GROQ_API_KEY in Render to enable automatic backup evaluation.");
        error.provider = "Groq";
        error.status = 503;
        throw error;
    }
    const messageContent = [{
        type: "text",
        text: instructions + "\n\nReturn ONLY a JSON object that strictly follows the supplied assessment schema. Score exactly the listed rubric criteria, in the same order, with integer scores from 1 to 4."
    }];
    if (imageFile) {
        messageContent.push({
            type: "image_url",
            image_url: { url: `data:${imageFile.mimetype};base64,${imageFile.buffer.toString("base64")}` }
        });
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
        const apiResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "Authorization": "Bearer " + GROQ_API_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({
                model: GROQ_MODEL,
                messages: [{ role: "user", content: messageContent }],
                temperature: 0.2,
                max_completion_tokens: 4096,
                reasoning_effort: "none",
                response_format: {
                    type: "json_schema",
                    json_schema: { name: "student_output_assessment", strict: true, schema: resultSchema }
                }
            }),
            signal: controller.signal
        });
        const payload = await apiResponse.json().catch(() => ({}));
        if (!apiResponse.ok) {
            const error = new Error(payload.error?.message || payload.message || "Groq returned an unsuccessful response.");
            error.status = apiResponse.status;
            error.provider = "Groq";
            throw error;
        }
        const text = payload.choices?.[0]?.message?.content;
        if (typeof text !== "string" || !text.trim()) {
            const error = new Error("Groq returned an empty assessment.");
            error.provider = "Groq";
            error.status = 502;
            throw error;
        }
        return { text };
    } catch (error) {
        if (error.name === "AbortError") {
            const timeoutError = new Error("Groq backup evaluation timed out.");
            timeoutError.provider = "Groq";
            timeoutError.status = 504;
            throw timeoutError;
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}


app.use(express.json({ limit: "1mb" }));

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "";
const ADMIN_EMAIL = "sereguillakimberly98@gmail.com";
const COMPLIMENTARY_ACCESS_EMAILS = new Set(["sereguillak@gmail.com"]);

async function getAuthenticatedAccess(req) {
    if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) return { error: "Authentication service is not configured on the server.", status: 503 };
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!token) return { error: "Please log in to continue.", status: 401 };
    const userClient = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: "Bearer " + token } } });
    const { data: userData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !userData || !userData.user) return { error: "Your login session is invalid or expired. Please log in again.", status: 401 };
    const user = userData.user;
    const email = (user.email || "").toLowerCase();
    if (email === ADMIN_EMAIL) return { user, userClient, isAdmin: true, subscription: null };
    if (COMPLIMENTARY_ACCESS_EMAILS.has(email)) return { user, userClient, isAdmin: false, isComplimentary: true, subscription: null };
    const { data: subscription, error: subscriptionError } = await userClient.from("teacher_subscriptions").select("status,expires_at,sheets_used,monthly_sheet_limit").eq("user_id", user.id).maybeSingle();
    if (subscriptionError) return { error: "Could not verify your subscription. Please try again.", status: 503 };
    if (!subscription || subscription.status !== "active" || !subscription.expires_at || new Date(subscription.expires_at) <= new Date()) return { error: "Your subscription is not active. Submit your GCash payment and wait for administrator approval.", status: 403, code: "SUBSCRIPTION_REQUIRED" };
    return { user, userClient, isAdmin: false, subscription };
}

async function requireTeacherAccess(req, res, next) {
    try { const access = await getAuthenticatedAccess(req); if (access.error) return res.status(access.status).json({ error: access.error, code: access.code || "ACCESS_DENIED" }); req.authAccess = access; next(); }
    catch (error) { console.error("Authentication check failed:", error.message); res.status(500).json({ error: "Unable to verify account access." }); }
}

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "access.html")));
app.get("/index.html", (req, res) => res.redirect("/"));
app.get("/app", async (req, res) => {
    try { const access = await getAuthenticatedAccess(req); if (access.error) return res.status(access.status).json({ error: access.error, code: access.code || "ACCESS_DENIED" }); res.sendFile(path.join(__dirname, "public", "index.html")); }
    catch (error) { console.error("App access check failed:", error.message); res.status(500).json({ error: "Unable to verify account access." }); }
});
app.use(express.static(path.join(__dirname, "public"), { index: false }));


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

// Extract the student's slogan from a camera photo or uploaded image.
app.post("/transcribe", requireTeacherAccess, upload.single("image"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "Please capture or upload a slogan photo." });
        }

        const response = await ai.models.generateContent({
            model: MODEL,
            contents: [{
                role: "user",
                parts: [
                    {
                        text: "Read and transcribe only the words that are visibly written in this student slogan image. Preserve the original wording, spelling, language, and line breaks as closely as possible. Do not translate, correct, summarize, or add commentary. If no text is legible, return an empty response."
                    },
                    {
                        inlineData: {
                            mimeType: req.file.mimetype,
                            data: req.file.buffer.toString("base64")
                        }
                    }
                ]
            }]
        });

        res.json({ text: (response.text || "").trim() });
    } catch (error) {
        console.error("Slogan transcription error:", {
            message: error.message,
            status: error.status || error.statusCode || null,
            code: error.code || null
        });

        const status = error.status || error.statusCode;
        const message = status === 401 || status === 403
            ? "Gemini authentication failed. Check the server's API key and model access."
            : status === 429
                ? "Gemini request limit reached. Please wait and try again."
                : "The slogan photo could not be read. Please try again with a clearer image.";

        res.status(500).json({ error: message });
    }
});



// PLAGIARISM CHECKER — independent of grading and answer-sheet allowance.
function plagiarismTokens(value) {
    return String(value || "").toLowerCase().normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9']+/g) || [];
}
function plagiarismSimilarity(left, right) {
    const a = plagiarismTokens(left), b = plagiarismTokens(right);
    if (a.length < 3 || b.length < 3) return 0;
    const shingles = tokens => {
        const set = new Set();
        for (let i = 0; i <= tokens.length - 4; i++) set.add(tokens.slice(i, i + 4).join(" "));
        return set;
    };
    const aa = shingles(a), bb = shingles(b);
    if (!aa.size || !bb.size) return 0;
    let common = 0;
    for (const item of aa) if (bb.has(item)) common++;
    return Math.round((common / (aa.size + bb.size - common)) * 100);
}
function plagiarismQueries(text) {
    const sentences = String(text).replace(/\s+/g, " ").split(/(?<=[.!?])\s+/)
        .map(s => s.trim()).filter(s => plagiarismTokens(s).length >= 5);
    const candidates = sentences.length ? sentences : [String(text).trim()];
    const unique = [];
    for (const sentence of candidates) {
        const phrase = sentence.length > 220 ? sentence.slice(0, 220) : sentence;
        if (!unique.some(item => item.toLowerCase() === phrase.toLowerCase())) unique.push(phrase);
        if (unique.length === 3) break;
    }
    return unique.map(phrase => '"' + phrase.replace(/"/g, "") + '"');
}
const plagiarismUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) cb(null, true);
        else cb(new Error("Upload a JPG, PNG, or WEBP poster/infographic image."));
    }
});
app.post("/plagiarism-check", requireTeacherAccess, plagiarismUpload.single("image"), async (req, res) => {
    try {
        if (!process.env.TAVILY_API_KEY) {
            return res.status(503).json({ error: "Public-web plagiarism search is not configured yet. Add TAVILY_API_KEY to the TEACHWISE Render environment variables." });
        }
        const outputType = String(req.body.outputType || "").toLowerCase();
        if (!["poster", "slogan", "infographic", "essay"].includes(outputType)) {
            return res.status(400).json({ error: "Choose poster, slogan, infographic, or essay." });
        }
        let submission = typeof req.body.text === "string" ? req.body.text.trim() : "";
        let extractionMethod = "typed text";
        if (req.file) {
            const vision = await ai.models.generateContent({
                model: MODEL,
                contents: [{ role: "user", parts: [
                    { text: "Transcribe all readable text from this student " + outputType + ". Preserve original language and wording. Do not summarize, translate, correct, or add commentary. Return only the text visible in the image." },
                    { inlineData: { mimeType: req.file.mimetype, data: req.file.buffer.toString("base64") } }
                ] }]
            });
            submission = String(vision.text || "").trim();
            extractionMethod = "image text extraction";
        }
        if (!submission || submission.length < 12) {
            return res.status(400).json({ error: "Enter the student's text or upload a clear poster/infographic image containing readable text." });
        }
        if (submission.length > 12000) return res.status(400).json({ error: "The extracted/submitted text is too long. Limit it to 12,000 characters." });

        const queries = plagiarismQueries(submission);
        const searchResults = await Promise.all(queries.map(async query => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 25000);
            try {
                const response = await fetch("https://api.tavily.com/search", {
                    method: "POST",
                    headers: { "Authorization": "Bearer " + process.env.TAVILY_API_KEY, "Content-Type": "application/json" },
                    body: JSON.stringify({ query, search_depth: "basic", max_results: 5, include_answer: false, include_raw_content: false, country: "philippines" }),
                    signal: controller.signal
                });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) {
                    const error = new Error(payload.detail || payload.message || "The public-web search provider returned an error.");
                    error.status = response.status;
                    throw error;
                }
                return Array.isArray(payload.results) ? payload.results : [];
            } finally { clearTimeout(timeout); }
        }));
        const sourceMap = new Map();
        for (const result of searchResults.flat()) {
            if (!result || !result.url) continue;
            const prior = sourceMap.get(result.url);
            const content = String(result.content || "");
            const score = plagiarismSimilarity(submission, content);
            if (!prior || score > prior.similarity) sourceMap.set(result.url, {
                title: String(result.title || "Web source").slice(0, 300),
                url: result.url,
                snippet: content.slice(0, 1200),
                similarity: score
            });
        }
        const sources = [...sourceMap.values()].sort((a, b) => b.similarity - a.similarity).slice(0, 10);
        const bestMatch = sources.reduce((max, source) => Math.max(max, source.similarity), 0);
        const referenceText = typeof req.body.referenceText === "string" ? req.body.referenceText.trim().slice(0, 12000) : "";
        const referenceSimilarity = referenceText ? plagiarismSimilarity(submission, referenceText) : null;
        const matchingSources = sources.filter(source => source.similarity > 0);
        res.json({
            outputType, extractedText: submission, extractionMethod,
            onlineSimilarity: bestMatch,
            referenceSimilarity,
            searchedQueries: queries.length,
            sources: matchingSources,
            checkedAt: new Date().toISOString(),
            note: "This is an indicative comparison of accessible public-web search snippets, not a definitive plagiarism determination. Search engines may miss sources, and similarity can reflect common phrases, quotations, or properly cited material."
        });
    } catch (error) {
        console.error("Plagiarism check failed:", { message: error.message, status: error.status || null });
        const status = Number(error.status);
        const message = error.name === "AbortError" ? "The public-web search timed out. Please try again." :
            status === 401 || status === 403 ? "Tavily could not authorize the request. Check the TAVILY_API_KEY in Render." :
            status === 429 ? "The Tavily free search allowance or rate limit has been reached. Please try again later." :
            status === 432 || status === 433 ? "Tavily rejected the request because of account or usage limits. Check your Tavily dashboard." :
            "The plagiarism check could not be completed. Please try again.";
        res.status([400,401,403,429,432,433,500,502,503,504].includes(status) ? status : 500).json({ error: message });
    }
});

// AI TEACHER ASSISTANT — creates teacher resources without consuming answer-sheet credits.
app.post("/teacher-assistant", requireTeacherAccess, async (req, res) => {
    try {
        const {
            gradeLevel, subject, topic, resourceType, language,
            additionalInstructions, competency, curriculumFramework,
            period, competencyCode, contentStandard, performanceStandard
        } = req.body || {};
        const allowedResources = ["lesson plan", "classroom activity", "worksheet", "quiz", "performance task", "rubric", "answer key", "differentiated activity"];
        const allowedLanguages = ["English", "Filipino", "Cebuano", "Hiligaynon", "Ilocano"];
        const allowedFrameworks = [
            "Not specified",
            "MATATAG Curriculum (K–10)",
            "K to 12 Basic Education Curriculum / MELCs",
            "Senior High School Curriculum",
            "Strengthened Senior High School Curriculum",
            "School-based or other curriculum"
        ];
        const allowedPeriods = [
            "Not specified", "Term 1", "Term 2", "Term 3"
        ];
        if (typeof gradeLevel !== "string" || !gradeLevel.trim() || gradeLevel.length > 60 ||
            typeof subject !== "string" || !subject.trim() || subject.length > 120 ||
            typeof topic !== "string" || !topic.trim() || topic.length > 500 ||
            !allowedResources.includes(resourceType) || !allowedLanguages.includes(language || "English") ||
            !allowedFrameworks.includes(curriculumFramework || "Not specified") ||
            !allowedPeriods.includes(period || "Not specified")) {
            return res.status(400).json({ error: "Please provide a valid grade level, subject, topic, resource type, curriculum framework, period, and supported language." });
        }
        const safeCompetency = typeof competency === "string" ? competency.trim().slice(0, 1200) : "";
        const safeCompetencyCode = typeof competencyCode === "string" ? competencyCode.trim().slice(0, 100) : "";
        const safeContentStandard = typeof contentStandard === "string" ? contentStandard.trim().slice(0, 1000) : "";
        const safePerformanceStandard = typeof performanceStandard === "string" ? performanceStandard.trim().slice(0, 1000) : "";
        const safeInstructions = typeof additionalInstructions === "string" ? additionalInstructions.trim().slice(0, 1500) : "";
        const hasOfficialReference = Boolean(safeCompetency || safeCompetencyCode || safeContentStandard || safePerformanceStandard);
        const prompt = `You are an experienced, supportive teaching assistant helping educators in the Philippines.
Create a practical, classroom-ready ${resourceType} and make its curriculum alignment explicit.

GRADE LEVEL: ${gradeLevel}
LEARNING AREA / SUBJECT: ${subject}
TOPIC: ${topic}
OUTPUT LANGUAGE: ${language || "English"}
CURRICULUM FRAMEWORK SELECTED BY TEACHER: ${curriculumFramework || "Not specified"}
QUARTER / SEMESTER: ${period || "Not specified"}
TEACHER-PROVIDED COMPETENCY CODE: ${safeCompetencyCode || "Not supplied"}
TEACHER-PROVIDED LEARNING COMPETENCY: ${safeCompetency || "Not supplied"}
TEACHER-PROVIDED CONTENT STANDARD: ${safeContentStandard || "Not supplied"}
TEACHER-PROVIDED PERFORMANCE STANDARD: ${safePerformanceStandard || "Not supplied"}
${safeInstructions ? "ADDITIONAL TEACHER INSTRUCTIONS: " + safeInstructions : ""}

CURRICULUM ALIGNMENT RULES (IMPORTANT):
- Treat the selected framework and all pasted standards/codes as teacher-provided reference information, not as independently verified official curriculum data.
- Never invent, guess, autocomplete, or alter a DepEd competency code, official standard, curriculum citation, or required quarter placement.
- If a teacher-provided competency or standard exists, quote or faithfully restate it, identify its key knowledge/skills, and map each learning objective, activity, and assessment component to that reference.
- Include a clearly labeled alignment table with columns: Teacher-provided competency/standard, Learning objective, Learning activity/resource section, Evidence of learning/assessment.
- Make the resource's objectives measurable and ensure the activity and assessment actually provide evidence for the stated competency.
- If only a code is provided without its wording, do not infer the official wording. Mark the reference as code supplied; wording needs teacher verification, and ask the teacher to consult the official guide.
- If no official competency or standard is provided, create only a provisional topic-based alignment using suggested learning objectives. Clearly label it "Suggested alignment — not verified against an official curriculum guide" and do not claim MATATAG, MELCs, or DepEd compliance.
- If the chosen framework, grade level, subject, or period appear inconsistent, flag the mismatch for teacher review instead of silently correcting it.
- Do not present AI-generated suggestions as official DepEd curriculum requirements.

LESSON PLAN TEMPLATE RULES (APPLY ONLY WHEN RESOURCE TYPE IS "lesson plan"):
- Format the lesson plan using the ILAW lesson plan template structure below. Keep the section names and sequence. Do not omit a section; if information is unavailable, write a clear editable placeholder such as [Teacher's Name] or [School/Section].
- Begin with the title LESSON PLAN, then include: Lesson Title; Learning Area/s; Name of Teacher/s; Grade Level and Section; No. of Sessions; References (books, websites, tools, etc.); and Declaration of AI Use. The declaration should state that AI was used as a tool and the teacher reviewed, edited, and takes responsibility for the final plan.
- Include an INTENTIONS section with a short statement about meaningful learning, followed by Learning Competency and Curriculum Standards, Content Standards, and Performance Standards. Distinguish teacher-provided official references from suggested/provisional alignment.
- Include measurable LEARNING OBJECTIVES aligned to the stated competency.
- Include LEARNER CONTEXT describing prior knowledge, readiness, diversity, learning needs, interests, and possible barriers. Do not invent actual class demographics; use an editable prompt if details were not supplied.
- Include LEARNING EXPERIENCE with an overview, then PRE-LESSON and a five-session sequence by default. If the teacher specifies a different number of sessions or duration, follow that instruction. For each session, provide session-specific objectives and concrete activities. Include a Flow/Procedure for each session with teacher and learner actions, scaffolding, guided practice, active retrieval, social learning, checks for understanding, and synthesis/reflection where appropriate.
- Include OPPORTUNITIES FOR INTEGRATION, identifying relevant connections such as entrepreneurship, social studies, business math, civics/AP, ICT, Filipino/local context, or personal development only when they genuinely fit.
- Include ASSESSMENT with formative assessment guidance and session-by-session checks/tasks. State criteria or expected evidence and how results inform next instruction. Include a final performance task when appropriate.
- Include WAYS FORWARD with extended learning opportunities, remediation/support, enrichment, and practical home/community connections.
- Include LEARNING RESOURCES, listing materials and tools needed for each session, with low-cost alternatives where possible.
- For readability, organize the five sessions in a Markdown table with one column per session where practical. Keep details actionable rather than vague.
- If teacher name, section, references, learner context, or session duration are not provided, use editable placeholders or mark them for completion. Never fabricate these details.

RESOURCE REQUIREMENTS:
- Make the material age-appropriate, inclusive, practical, and realistic for Philippine classrooms.
- Use familiar Philippine contexts and examples where appropriate, without stereotyping.
- Give clear headings, numbered steps, and ready-to-use content.
- For quizzes, include an answer key and a sensible mix of question types when appropriate.
- For classroom activities and other non-lesson-plan resources, include objectives, materials, procedure, time estimates, and a quick way to check learning. For lesson plans, follow the ILAW lesson plan template rules above.
- For rubrics, use clear observable criteria and performance descriptions; make point totals explicit and tie criteria to the stated learning objectives.
- For worksheets, include student directions and enough space or prompts for responses.
- Keep student information private; do not request names or sensitive personal data.
- End with a brief "Teacher Review" note reminding the teacher to verify alignment against the current official curriculum guide and adapt the resource to actual learners and school requirements.
Return the complete resource in clean, readable Markdown.`;

        const response = await ai.models.generateContent({
            model: MODEL,
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            config: { temperature: 0.5, maxOutputTokens: 5000 }
        });
        const output = (response.text || "").trim();
        if (!output) return res.status(502).json({ error: "The AI assistant did not return a resource. Please try again." });
        res.json({
            output,
            resourceType,
            language: language || "English",
            curriculumFramework: curriculumFramework || "Not specified",
            alignmentBasis: hasOfficialReference ? "teacher-provided-reference" : "provisional-topic-based"
        });
    } catch (error) {
        console.error("AI Teacher Assistant error:", {
            message: error.message,
            status: error.status || error.statusCode || null,
            code: error.code || null
        });
        const status = error.status || error.statusCode;
        const message = status === 429
            ? "The AI request limit has been reached. Please wait a moment and try again."
            : status === 401 || status === 403
                ? "The AI service could not authorize this request. Please contact the administrator."
                : "The AI Teacher Assistant could not create the resource. Please try again.";
        res.status(500).json({ error: message });
    }
});

// QUESTION PAPER GENERATOR — independent of answer-sheet scanning and credit consumption.
app.post("/question-paper", requireTeacherAccess, async (req, res) => {
    try {
        const {
            gradeLevel, subject, topic, questionTypes, questionCount,
            totalPoints, difficulty, language, curriculumFramework,
            competency, additionalInstructions, includeTOS
        } = req.body || {};
        const allowedGrades = ["Kindergarten", "Grade 1", "Grade 2", "Grade 3", "Grade 4", "Grade 5", "Grade 6", "Grade 7", "Grade 8", "Grade 9", "Grade 10", "Grade 11", "Grade 12"];
        const allowedTypes = ["Multiple choice", "True or false", "Identification", "Matching type", "Enumeration", "Short answer", "Essay"];
        const allowedDifficulties = ["Easy", "Moderate", "Challenging", "Mixed"];
        const allowedLanguages = ["English", "Filipino", "Cebuano", "Hiligaynon", "Ilocano"];
        const count = Number(questionCount);
        const points = Number(totalPoints);
        if (!allowedGrades.includes(gradeLevel) ||
            typeof subject !== "string" || !subject.trim() || subject.length > 120 ||
            typeof topic !== "string" || !topic.trim() || topic.length > 700 ||
            !Array.isArray(questionTypes) || !questionTypes.length || questionTypes.length > allowedTypes.length ||
            questionTypes.some(type => !allowedTypes.includes(type)) ||
            !Number.isInteger(count) || count < 5 || count > 60 ||
            !Number.isFinite(points) || points < 5 || points > 200 ||
            !allowedDifficulties.includes(difficulty) ||
            !allowedLanguages.includes(language || "English")) {
            return res.status(400).json({ error: "Please check the grade, subject, topic, question types, question count (5–60), points (5–200), difficulty, and language." });
        }
        const safeFramework = typeof curriculumFramework === "string" ? curriculumFramework.trim().slice(0, 120) : "Not specified";
        const safeCompetency = typeof competency === "string" ? competency.trim().slice(0, 1200) : "";
        const safeInstructions = typeof additionalInstructions === "string" ? additionalInstructions.trim().slice(0, 1500) : "";
        const typesText = questionTypes.join(", ");
        const prompt = `You are an experienced assessment specialist supporting Philippine teachers. Create a complete, ready-to-edit examination paper and its teacher-only supporting materials.

GRADE LEVEL: ${gradeLevel}
SUBJECT: ${subject}
TOPIC / COVERAGE: ${topic}
QUESTION TYPES TO USE: ${typesText}
TOTAL NUMBER OF NUMBERED QUESTIONS: ${count}
TARGET TOTAL POINTS: ${points}
DIFFICULTY: ${difficulty}
OUTPUT LANGUAGE: ${language || "English"}
CURRICULUM FRAMEWORK SELECTED: ${safeFramework}
TEACHER-PROVIDED LEARNING COMPETENCY: ${safeCompetency || "Not supplied"}
INCLUDE TABLE OF SPECIFICATIONS: ${includeTOS === false ? "No" : "Yes"}
ADDITIONAL INSTRUCTIONS: ${safeInstructions || "None"}

REQUIREMENTS:
1. Return these sections in this exact order: EXAMINATION PAPER; TABLE OF SPECIFICATIONS (if requested); ANSWER KEY AND SCORING GUIDE; TEACHER REVIEW.
2. Examination paper must have editable blanks for school name, teacher, learner name, grade/section, date, and score. Add clear student directions and numbered questions.
3. Use only the requested question formats. Distribute the requested total number of questions sensibly across the selected formats; the total numbered questions must equal ${count}. Keep numbering continuous.
4. Make questions age-appropriate, unambiguous, accurate, aligned to the supplied topic and teacher-provided competency, and avoid trick wording. Do not assume a specific official curriculum standard or invent DepEd codes.
5. Allocate points so the sum is exactly ${points}. State the points for every item or clearly for each item group, and show the total.
6. If a Table of Specifications is requested, include a table with content/topic area, learning objective or skill, cognitive level (remember, understand, apply, analyze, evaluate/create as appropriate), number of items, item numbers, and points. Totals must reconcile exactly with the examination.
7. Provide a separate answer key for objective items. For essay/short-answer/open-ended items, give sample acceptable answers or a concise scoring rubric and note reasonable equivalent responses. Never make the key visible in the student paper section.
8. For matching type, provide distinct lists and a clear response format. For multiple choice, use plausible distractors and one best answer. For true/false, avoid ambiguous statements. For enumeration, specify how many responses are required.
9. If the competency is not supplied, label the alignment as topic-based and provisional. Do not claim official DepEd/MATATAG/MELC compliance.
10. Ensure all section totals, question counts, item references, and answer keys are internally consistent. Do not include fabricated school or teacher details.
11. Keep the result clean, printable, and easy to copy into a school document. Use Markdown tables where helpful.
12. End with a brief teacher review reminder to verify accuracy, curriculum alignment, accommodations, and school assessment policies before administering.
Return only the complete examination package in ${language || "English"}.`;
        const response = await ai.models.generateContent({
            model: MODEL,
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            config: { temperature: 0.35, maxOutputTokens: 7000 }
        });
        const output = (response.text || "").trim();
        if (!output) return res.status(502).json({ error: "The question paper generator returned an empty result. Please try again." });
        res.json({ output, gradeLevel, subject, topic, questionCount: count, totalPoints: points, language: language || "English", includesTOS: includeTOS !== false });
    } catch (error) {
        console.error("Question paper generation error:", {
            message: error.message,
            status: error.status || error.statusCode || null,
            code: error.code || null
        });
        const status = error.status || error.statusCode;
        const message = status === 429
            ? "The AI request limit has been reached. Please wait a moment and try again."
            : status === 401 || status === 403
                ? "The AI service could not authorize this request. Please contact the administrator."
                : "The Question Paper Generator could not create the examination. Please try again.";
        res.status(500).json({ error: message });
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

app.post("/evaluate", requireTeacherAccess, upload.single("image"), async (req, res) => {
    try {
        const {
            school,
            teacher,
            assessmentCategory,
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

        const allowedCategories = ["quiz", "formative", "summative1", "summative2", "performance", "project", "general"];
        const category = assessmentCategory || "general";
        if (!allowedCategories.includes(category)) return res.status(400).json({ error: "Invalid assessment category." });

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
ASSESSMENT CATEGORY: ${category}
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

        // Try Gemini first. Retry provider failures, then fail over to Groq if configured.
        let response;
        let evaluationProvider = "Gemini";
        try {
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    response = await ai.models.generateContent({
                        model: MODEL,
                        contents: [{ role: "user", parts: content }],
                        config: { responseMimeType: "application/json", responseSchema: resultSchema }
                    });
                    break;
                } catch (aiError) {
                    const aiStatus = Number(aiError.status || aiError.statusCode || aiError.error?.code);
                    const networkFailure = ["ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(aiError.code);
                    const retryable = [401, 403, 404, 408, 429, 500, 502, 503, 504].includes(aiStatus) ||
                        networkFailure || /UNAVAILABLE|high demand|temporarily unavailable|overloaded/i.test(aiError.message || "");
                    if (!retryable || attempt === 3) throw aiError;
                    const waitMs = attempt * 1000;
                    console.warn(`Gemini evaluation failed (attempt ${attempt}/3); retrying in ${waitMs}ms.`);
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                }
            }
        } catch (aiError) {
            if (!GROQ_API_KEY) throw aiError;
            console.warn("Gemini evaluation unavailable; switching to Groq backup provider.", {
                status: aiError.status || aiError.statusCode || null,
                code: aiError.code || null
            });
            response = await generateGroqAssessment({
                instructions,
                imageFile: imageOutput ? req.file : null,
                resultSchema
            });
            evaluationProvider = "Groq";
        }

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

        // Consume one sheet only after Gemini returned a valid assessment.
        // Failed/temporarily unavailable AI requests must not use a teacher's allowance.
        if (!req.authAccess.isAdmin && !req.authAccess.isComplimentary) {
            const { data: allowance, error: allowanceError } = await req.authAccess.userClient.rpc("consume_teacher_sheet");
            if (allowanceError) {
                console.error("Usage allowance check failed:", allowanceError.message);
                return res.status(503).json({ error: "The assessment was generated, but your sheet allowance could not be verified. Please try again." });
            }
            if (allowance !== true) {
                return res.status(403).json({ error: "Your 500-sheet subscription allowance has been used. Renew your subscription to continue.", code: "LIMIT_REACHED" });
            }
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
            school: school || "Not specified",
            teacher: teacher || "Not specified",
            assessmentCategory: category,
            student,
            section,
            gradeLevel,
            subject,
            topic,
            type,
            rubric,
            percentage,
            performance,
            aiProvider: evaluationProvider,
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

        if (error.provider === "Groq") {
            message = "Gemini was unavailable and the Groq backup could not complete the evaluation. Please try again shortly. Your sheet allowance was not used.";
        } else if (status === 401) {
            message = "Gemini authentication failed. Check the server API key. A configured backup provider will be attempted automatically.";
        } else if (status === 403) {
            message = "Gemini denied this request. Check the Google AI Studio API key and model access. A configured backup provider will be attempted automatically.";
        } else if (status === 429) {
            message = "Gemini rate limit was reached. The system attempted the configured backup provider; please try again if it is also busy.";
        } else if (status === 400) {
            message = "Gemini rejected the evaluation request. Check the submitted content and request configuration.";
        } else if (status === 404) {
            message = "The requested Gemini model was not found. Check GEMINI_MODEL and the models available to your API key.";
        } else if ([500, 502, 503, 504].includes(Number(status)) ||
                   /UNAVAILABLE|high demand|temporarily unavailable/i.test(error.message || "")) {
            message = "Gemini is temporarily busy. The system retried automatically, but the AI service is still unavailable. Please wait a moment and try again. Your sheet allowance was not used.";
        } else if (!status && (error.code === "ENOTFOUND" || error.code === "ECONNRESET" || error.code === "ETIMEDOUT")) {
            message = "The server could not connect to Gemini. Check the hosting service's internet connection and try again.";
        } else if (error.message === "No AI assessment was returned." ||
                   error.message === "AI returned an invalid rubric assessment.") {
            message = error.message;
        }

        const httpStatus = [400, 401, 403, 404, 429, 500, 502, 503, 504].includes(Number(status)) ? Number(status) : 500;
        res.status(httpStatus).json({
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
    console.log(`TEACHWISE: http://localhost:${PORT}`);
});

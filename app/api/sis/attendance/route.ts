import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import {
  getSISReadToken,
  validateSISReadToken,
  unauthorizedResponse,
  jsonResponse,
  serverErrorResponse,
} from "@/lib/auth/sis/bearer-auth";

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: Request) {
  const headers = req.headers;
  const token = getSISReadToken(headers);
  if (!validateSISReadToken(token)) {
    return unauthorizedResponse();
  }

  const { searchParams } = new URL(req.url);
  const date = searchParams.get("date");

  if (!date || !DATE_REGEX.test(date)) {
    return jsonResponse(
      { error: "Invalid or missing date parameter. Use YYYY-MM-DD." },
      400,
    );
  }

  const parsed = new Date(`${date}T00:00:00`);
  if (isNaN(parsed.getTime())) {
    return jsonResponse({ error: "Invalid date parameter." }, 400);
  }

  const supabase = createServiceClient();
  if (!supabase) {
    return serverErrorResponse();
  }

  // 1. Find the active, non-archived academic session.
  const { data: sessions, error: sessionError } = await supabase
    .from("academic_sessions")
    .select("id, name")
    .eq("is_active", true)
    .eq("archived", false)
    .order("created_at", { ascending: false })
    .limit(1);

  if (sessionError) {
    return serverErrorResponse("Failed to load academic session.");
  }

  const session = (sessions || [])[0];
  if (!session) {
    return jsonResponse(
      { error: "No active academic session found." },
      404,
    );
  }

  // 2. Load non-archived classes.
  const { data: classes, error: classesError } = await supabase
    .from("classes")
    .select("id, name, sort_order")
    .eq("archived", false)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true });

  if (classesError) {
    return serverErrorResponse("Failed to load classes.");
  }

  const classById = new Map<string, { id: string; name: string }>();
  (classes || []).forEach((c) => {
    classById.set(String(c.id), { id: String(c.id), name: String(c.name) });
  });

  // 3. Load non-archived sections.
  const { data: sections, error: sectionsError } = await supabase
    .from("sections")
    .select("id, class_id, name")
    .eq("archived", false);

  if (sectionsError) {
    return serverErrorResponse("Failed to load sections.");
  }

  const sectionById = new Map<string, { id: string; classId: string; name: string }>();
  (sections || []).forEach((s) => {
    sectionById.set(String(s.id), {
      id: String(s.id),
      classId: String(s.class_id),
      name: String(s.name),
    });
  });

  // 4. Load active students for the active session.
  const { data: students, error: studentsError } = await supabase
    .from("students")
    .select(
      "id, first_name, last_name, father_name, roll_number, class_id, section_id, form_b, sis_student_id",
    )
    .eq("academic_session_id", session.id)
    .eq("status", "ACTIVE");

  if (studentsError) {
    return serverErrorResponse("Failed to load students.");
  }

  // 5. Load attendance rows for the date and session.
  const { data: attendanceRows, error: attendanceError } = await supabase
    .from("attendance")
    .select("student_id, status")
    .eq("academic_session_id", session.id)
    .eq("attendance_date", date);

  if (attendanceError) {
    return serverErrorResponse("Failed to load attendance.");
  }

  const attendanceByStudent = new Map<string, string | null>();
  (attendanceRows || []).forEach((r) => {
    attendanceByStudent.set(String(r.student_id), String(r.status || null));
  });

  const RECOGNIZED_STATUSES = new Set(["PRESENT", "ABSENT", "LEAVE"]);

  // 6. Group students by class + section (only non-archived classes/sections).
  const classSectionKey = (classId: string, sectionId: string) =>
    `${classId}|${sectionId}`;

  const groups = new Map<string, {
    classId: string;
    className: string;
    sectionId: string | null;
    sectionName: string | null;
    students: Array<{
      studentId: string;
      name: string;
      fatherName: string | null;
      rollNumber: string | null;
      formB: string | null;
      sisStudentId: string | null;
      status: "present" | "absent" | "leave" | "other";
      rawStatus: string | null;
    }>;
  }>();

  (students || []).forEach((s) => {
    const classId = String(s.class_id || "");
    const sectionId = String(s.section_id || "");

    // Only include students in non-archived classes and sections.
    if (!classById.has(classId)) return;
    if (sectionId && !sectionById.has(sectionId)) return;
    if (!sectionId) return; // students must belong to a section

    const cls = classById.get(classId)!;
    const sec = sectionById.get(sectionId)!;
    const key = classSectionKey(classId, sectionId);

    if (!groups.has(key)) {
      groups.set(key, {
        classId: cls.id,
        className: cls.name,
        sectionId: sec.id,
        sectionName: sec.name,
        students: [],
      });
    }

    const studentId = String(s.id);
    const rawStatus = attendanceByStudent.get(studentId) || null;
    const recognized = rawStatus ? RECOGNIZED_STATUSES.has(rawStatus) : false;

    const formB = String((s.form_b as string | null) || "").trim();
    const sisStudentId = String((s.sis_student_id as string | null) || "").trim();

    groups.get(key)!.students.push({
      studentId,
      name: `${String(s.first_name || "")} ${String(s.last_name || "")}`.trim(),
      fatherName: (s.father_name as string | null) || null,
      rollNumber: (s.roll_number as string | null) || null,
      formB: formB || null,
      sisStudentId: sisStudentId || null,
      status: recognized
        ? (rawStatus!.toLowerCase() as "present" | "absent" | "leave" | "other")
        : "other",
      rawStatus,
    });
  });

  // Sort students within each group by roll number (numeric-aware fallback).
  const rollCompare = (a: string, b: string) => {
    const na = Number(a);
    const nb = Number(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return a.localeCompare(b);
  };

  groups.forEach((g) => {
    g.students.sort((a, b) => rollCompare(a.rollNumber || "", b.rollNumber || ""));
  });

  // 7. Build class entries and compute readiness.
  const classEntries = Array.from(groups.values()).map((g) => {
    const allRecognized = g.students.every((s) => s.rawStatus !== null);
    return {
      classId: g.classId,
      className: g.className,
      sectionId: g.sectionId!,
      sectionName: g.sectionName!,
      ready: allRecognized,
      students: g.students,
    };
  });

  const ready = classEntries.length > 0 && classEntries.every((c) => c.ready);

  return jsonResponse({
    ready,
    date,
    session: {
      id: session.id,
      name: session.name,
    },
    classes: classEntries,
  });
}

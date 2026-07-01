// =============================================================
// 다함께교실 — Edge Function: /translate (F1 교과서 OCR 번역)
// 파일: supabase/functions/translate/index.ts
//
// 역할: 교과서 사진 → OCR(텍스트 추출) → 선택 언어로 번역
// 사용 API: OpenAI GPT-4o (OCR + 번역을 하나로)
// 보안: API 키는 이 서버 환경변수에만 존재. 앱·웹은 이 함수만 호출.
// =============================================================

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// CORS: 앱·웹 어디서든 호출 가능하도록
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// 지원 언어 (PRD 3장 · 6개 언어)
const LANG_NAMES: Record<string, string> = {
  ru: "러시아어(Russian)",
  zh: "중국어(Chinese)",
  vi: "베트남어(Vietnamese)",
  uz: "우즈베크어(Uzbek)",
  kk: "카자흐어(Kazakh)",
  ko: "한국어(Korean)",
};

Deno.serve(async (req) => {
  // 브라우저 preflight 처리
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // ── 입력 받기 ──
    const { imageBase64, text, targetLang } = await req.json();

    if (!targetLang || !LANG_NAMES[targetLang]) {
      return new Response(
        JSON.stringify({ error: "targetLang 필수 (ru, zh, vi, uz, kk, ko)" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const openaiKey = Deno.env.get("OPENAI_API_KEY");
    if (!openaiKey) {
      return new Response(
        JSON.stringify({ error: "서버에 OPENAI_API_KEY가 설정되지 않았습니다" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    let sourceText = text || "";

    // ── 1단계: 이미지가 있으면 OCR (GPT-4o 비전) ──
    if (imageBase64 && !text) {
      const ocrResponse = await fetch(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${openaiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [
              {
                role: "system",
                content:
                  "당신은 OCR 전문가입니다. 이미지에서 한국어 텍스트를 정확히 추출하세요. 추출한 텍스트만 반환하고 다른 설명은 하지 마세요.",
              },
              {
                role: "user",
                content: [
                  {
                    type: "image_url",
                    image_url: {
                      url: `data:image/jpeg;base64,${imageBase64}`,
                    },
                  },
                  {
                    type: "text",
                    text: "이 이미지에서 모든 한국어 텍스트를 정확히 추출해주세요.",
                  },
                ],
              },
            ],
            max_tokens: 2000,
          }),
        },
      );

      const ocrData = await ocrResponse.json();

      if (ocrData.error) {
        return new Response(
          JSON.stringify({ error: `OCR 실패: ${ocrData.error.message}` }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      sourceText = ocrData.choices[0].message.content;
    }

    // 텍스트가 없으면 에러
    if (!sourceText.trim()) {
      return new Response(
        JSON.stringify({ error: "추출할 텍스트가 없습니다. 이미지 또는 텍스트를 보내주세요." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // ── 2단계: 번역 (GPT-4o) ──
    const translateResponse = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [
            {
              role: "system",
              content: `당신은 초등학생용 교육 콘텐츠 전문 번역가입니다. 다음 한국어 텍스트를 ${LANG_NAMES[targetLang]}로 번역하세요. 초등학생이 이해하기 쉽게 자연스러운 표현을 사용하세요. 번역 결과만 반환하세요.`,
            },
            {
              role: "user",
              content: sourceText,
            },
          ],
          max_tokens: 2000,
        }),
      },
    );

    const translateData = await translateResponse.json();

    if (translateData.error) {
      return new Response(
        JSON.stringify({ error: `번역 실패: ${translateData.error.message}` }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const resultText = translateData.choices[0].message.content;

    // ── 3단계: DB에 기록 저장 (로그인한 사용자만) ──
    const authHeader = req.headers.get("Authorization");
    if (authHeader) {
      try {
        const supabase = createClient(
          Deno.env.get("SUPABASE_URL")!,
          Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
        );

        const {
          data: { user },
        } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));

        if (user) {
          await supabase.from("translations").insert({
            user_id: user.id,
            type: "ocr",
            source_text: sourceText,
            target_lang: targetLang,
            result_text: resultText,
          });
        }
      } catch {
        // DB 저장 실패해도 번역 결과는 반환 (저장은 부가 기능)
        console.error("DB 저장 실패 — 번역 결과는 정상 반환합니다");
      }
    }

    // ── 결과 반환 ──
    return new Response(
      JSON.stringify({ sourceText, resultText }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    return new Response(
      JSON.stringify({ error: (error as Error).message }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});
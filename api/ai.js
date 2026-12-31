import { timingSafeEqual } from 'node:crypto';
// api/ai.js — Vercel serverless function
// Три провайдера: Gemini, Cerebras, Groq. Каждый со своей ротацией ключей.
// priority: "quality" — сначала Gemini, потом Cerebras, потом Groq (для генерации теста)
// priority: "speed"   — сначала Groq, потом Cerebras, потом Gemini (для проверки ответов ученика в реальном времени)

// Base64-аудіо для транскрипції (Whisper) важче, ніж звичайний JSON з
// текстом — дефолтний ліміт Vercel body parser (1mb) занадто малий для
// довшої диктовки. Піднімаємо до 10mb (~7 хвилин webm/opus аудіо).
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb',
    },
  },
};

function loadKeys(prefix) {
  const keys = [];
  for (let i = 1; i <= 30; i++) {
    const k = process.env[prefix + '_' + i];
    if (k) keys.push(k);
  }
  return keys;
}

// Жоден provider раніше не мав таймауту на fetch — якщо провайдер завис
// (не відповів ні успіхом, ні помилкою), сервер чекав НЕСКІНЧЕННО довго,
// поки Vercel сам не вб'є функцію. Звідси "крутиться кружечок 2+ хвилини
// і нічого". PROVIDER_TIMEOUT_MS обмежує очікування одного провайдера —
// якщо не встиг, вважаємо це помилкою цього провайдера і йдемо до
// наступного в ланцюжку, а не висимо назавжди.
const PROVIDER_TIMEOUT_MS = 15000;

async function fetchWithTimeout(url, options, timeoutMs = PROVIDER_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function tryGroq(body, keys) {
  let lastError = null, lastStatus = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      const response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + keys[i] },
        // response_format:json_object примушує модель віддавати СИНТАКСИЧНО
        // валідний JSON (правильне екранування лапок тощо) — без цього
        // модель іноді забуває заескейпити " всередині тексту питання, і
        // JSON.parse на фронті падає з "Expected ':' after property name".
        body: JSON.stringify({ ...body, response_format: { type: 'json_object' } }),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = 'Groq HTTP ' + response.status + ' on key #' + (i + 1);
        lastStatus = response.status;
        continue;
      }
      const data = await response.json();
      if (!response.ok) {
        lastError = 'Groq HTTP ' + response.status + ' on key #' + (i + 1);
        lastStatus = response.status;
        continue;
      }
      return { ok: true, data: {...data, model_used: data.model || body.model || null}, providerUsed: 'groq', keyIndex: i + 1 };
    } catch (e) {
      lastError = 'Groq network error on key #' + (i + 1) + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
      continue;
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

// Cerebras — OpenAI-совместимый формат, как Groq. Бесплатный тариф:
// 1 млн токенов/день, без карты.
//
// 2026-10-19 QA: 'llama-3.3-70b' стабільно повертає HTTP 404 "Model does
// not exist or you do not have access to it" на ВСІХ запитах (не тільки
// великих) — рядок моделі збігається з офіційним реєстром Cerebras, тож
// це схоже на обмеження доступу цього акаунту/тарифу до цієї моделі, а не
// на друкарську помилку. Замість сліпої заміни (ризик вгадати ще одну
// недоступну модель) — пробуємо 'llama-3.3-70b' першим (як і раніше), і
// лише при HTTP 404 на цій моделі повторюємо той самий запит з
// 'gpt-oss-120b' (підтверджено доступна на Cerebras: support.cerebras.net
// та офіційна ai-sdk/promptfoo документація), перш ніж переходити до
// наступного ключа. Якщо виявиться, що 'llama-3.3-70b' взагалі ніколи не
// спрацьовує — можна буде прибрати першу спробу і лишити тільки
// gpt-oss-120b, але поки лишаємо обидві, щоб нічого не зламати, якщо
// доступ до llama відновиться.
const CEREBRAS_MODEL_PRIMARY = 'llama-3.3-70b';
const CEREBRAS_MODEL_FALLBACK = 'gpt-oss-120b';

async function tryCerebras(body, keys) {
  let lastError = null, lastStatus = null;
  for (let i = 0; i < keys.length; i++) {
    for (const model of [CEREBRAS_MODEL_PRIMARY, CEREBRAS_MODEL_FALLBACK]) {
      try {
        const response = await fetchWithTimeout('https://api.cerebras.ai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + keys[i] },
          body: JSON.stringify({ ...body, model, response_format: { type: 'json_object' } }),
        });
        if (response.status === 429 || response.status >= 500) {
          lastError = 'Cerebras HTTP ' + response.status + ' on key #' + (i + 1) + ' model ' + model;
          lastStatus = response.status;
          continue;
        }
        const data = await response.json();
        if (!response.ok) {
          lastError = 'Cerebras HTTP ' + response.status + ' on key #' + (i + 1) + ' model ' + model;
          lastStatus = response.status;
          // 404 "model not found" — ця модель недоступна на цьому акаунті,
          // пробуємо fallback-модель з тим самим ключем. Будь-яка інша
          // помилка (401, 400 тощо) з fallback-моделлю теж не допоможе, але
          // спроба дешева (1 зайвий HTTP-запит), тож не ускладнюємо логіку.
          if (response.status === 404 && model === CEREBRAS_MODEL_PRIMARY) continue;
          break; // не-404 помилка (або вже fallback не спрацював) — йдемо до наступного ключа
        }
        return { ok: true, data: {...data, model_used: data.model || model}, providerUsed: 'cerebras', keyIndex: i + 1 };
      } catch (e) {
        lastError = 'Cerebras network error on key #' + (i + 1) + ' model ' + model + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
        break;
      }
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

// ⚠️ ВАЖНО: у Google модели периодически "умирают" (deprecation) или просто
// выходит дешевле поколение. Раньше имя было зашито прямо в код — любая
// смена требовала правки файла и редеплоя. Теперь это переменная окружения
// GEMINI_MODEL в Vercel (Project Settings → Environment Variables) — смена
// модели = поменять значение там и всё, без деплоя. Значение ниже — только
// дефолт на случай, если переменная не задана, не "текущая актуальная
// модель"; актуальное имя смотреть на https://ai.google.dev/gemini-api/docs/models
//
// 2026-10-20: В Vercel GEMINI_MODEL был запінен на 'gemini-2.5-flash-lite' —
// Google ограничил доступ к этой модели (только для аккаунтов, уже активно
// её использовавших), поэтому все запросы падали с "model_dead" 404.
// Чтобы можно было менять модель прямо тут без лазания в Vercel UI —
// хардкод ниже ВСЕГДА побеждает переменную окружения. Хочешь сменить
// модель для теста — просто поменяй строку ниже и запушь.
const GEMINI_MODEL = 'gemini-3.1-flash-lite'; // ← меняй тут, не в Vercel

// 27.10.2026, Олексій: для укр.мови (розпізнавання почерку в диктантах/творах)
// flash-lite занадто слабо читає щільний курсив — вигадує неіснуючі слова.
// Замість зміни GEMINI_MODEL ГЛОБАЛЬНО (що підняло б ціну і для алгебри,
// географії тощо, де короткий текст і flash-lite вистачає), бекенд може
// передати body.gemini_model — опціональний оверрайд ЛИШЕ для цього
// конкретного запиту. Якщо не передано — поведінка для всіх інших
// предметів лишається точно такою ж, як і раніше (дефолт GEMINI_MODEL).
async function tryGemini(body, keys) {
  const model = body.gemini_model || GEMINI_MODEL;
  const geminiMessages = body.messages || [];
  const systemMsg = geminiMessages.find(m => m.role === 'system')?.content || '';
  const userMsgs = geminiMessages.filter(m => m.role !== 'system');
  // Algebra Pack шлёт body.images — масив base64 (без data: префіксу) +
  // mime_type. Це фото зошита учня і/або сторінки підручника. Вкладаємо
  // їх inline_data в ОСТАННЄ user-повідомлення, бо саме там просимо
  // порівняти фото з еталоном.
  const images = Array.isArray(body.images) ? body.images : [];
  const contents = userMsgs.map((m, idx) => {
    const parts = [{ text: m.content }];
    if (idx === userMsgs.length - 1 && images.length) {
      for (const img of images) {
        if (img && img.data) {
          parts.push({ inline_data: { mime_type: img.mime_type || 'image/jpeg', data: img.data } });
        }
      }
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts
    };
  });

  let lastError = null, lastStatus = null;
  // 19.10.2026 QA: лог завжди показував лише "key #5" (останній перебраний
  // ключ) — незрозуміло, падає один конкретний ключ чи ВСІ ключі з однаковим
  // 503. keyStatuses збирає статус КОЖНОГО ключа, щоб відповідь при повному
  // провалі показувала розподіл, а не тільки останню спробу.
  const keyStatuses = [];
  // 19.10.2026: "5/5 keys failed (400x1, 503x4)" каже, скільки, але не ЩО
  // саме відповів Google на той один 400 (найімовірніше винуватець — 503 це
  // типовий "перевантажено", а 400 на тому самому запиті, що в решти ключів
  // дає 503, схоже на проблему з GEMINI_MODEL/форматом, а не з конкретним
  // ключем). Зберігаємо тіло відповіді для ПЕРШОГО входження кожного
  // унікального статусу.
  const bodyByStatus = {};
  for (let i = 0; i < keys.length; i++) {
    try {
      const gRes = await fetchWithTimeout(
        'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + keys[i],
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: systemMsg ? { parts: [{ text: systemMsg }] } : undefined,
            contents,
            generationConfig: {
              temperature: body.temperature ?? 0.5,
              maxOutputTokens: body.max_tokens ?? 1000,
              responseMimeType: 'application/json',
              // Опціонально: media_resolution ('low'|'medium'|'high') різко
              // знижує кількість visual-токенів на фото (1120 за замовчуванням
              // → 280 на 'low', 560 на 'medium') — досі НІХТО в бекенді цим не
              // користувався, тому за замовчуванням поведінка НЕ змінюється
              // (undefined -> Google сам ставить unspecified=1120, як і раніше).
              ...(body.media_resolution
                ? { mediaResolution: 'MEDIA_RESOLUTION_' + String(body.media_resolution).toUpperCase() }
                : {})
            }
          })
        }
      );

      const gData = await gRes.json().catch(() => null);
      const text = gData?.candidates?.[0]?.content?.parts?.[0]?.text;
      const rawMsg = gData?.error?.message || '';
      const modelDead = gRes.status === 404 && /no longer available|not found|not supported/i.test(rawMsg);

      if (gRes.status === 429 || gRes.status >= 500) {
        lastError = 'Gemini HTTP ' + gRes.status + ' on key #' + (i + 1);
        lastStatus = gRes.status;
        keyStatuses.push(gRes.status);
        if (!bodyByStatus[gRes.status]) bodyByStatus[gRes.status] = '[details omitted]';
        continue;
      }

      // 19.10.2026 QA: раніше тут був break — припинення спроб ВСІХ
      // наступних ключів після ОДНОГО 404 "model not found". На практиці
      // Google інколи віддає такий 404 як ФЛЕПНУВШУ, проминущу помилку на
      // окремий запит ще ДО офіційної дати зняття моделі з публічного
      // доступу (задокументована поведінка, не тільки в нас) — за секунди
      // після такого 404 той самий GEMINI_MODEL з іншим ключем відповідав
      // нормально. break перетворював один проминущий глюк на повний
      // провал перевірки учня (решта 4 ключі навіть не пробувались).
      // Тепер continue — пробуємо решту ключів так само, як і для 429/5xx;
      // якщо модель ДІЙСНО знята, усі ключі однаково впадуть у model_dead,
      // і це так само чесно відобразиться як "5/5 model_dead" в діагностиці.
      if (modelDead) {
        lastError = 'Gemini model "' + model + '" is deprecated by Google: ' + '[details omitted]';
        lastStatus = 502; // не пробрасываем чужой 404 как свой — это не "роут не найден"
        keyStatuses.push('model_dead');
        continue;
      }

      if (!gRes.ok || !text) {
        lastError = 'Gemini HTTP ' + gRes.status + ' on key #' + (i + 1);
        // Любую прочую ошибку тоже не отдаём клиенту как есть, если это 4xx
        // не из нашего собственного роутинга — переводим в 502.
        lastStatus = gRes.status >= 400 && gRes.status < 500 ? 502 : gRes.status;
        keyStatuses.push(gRes.status);
        if (!bodyByStatus[gRes.status]) bodyByStatus[gRes.status] = '[details omitted]';
        continue;
      }

      return {
        ok: true,
        data: {
          choices: [{ message: { content: text } }],
          model_used: gData?.modelVersion || model,
          // usageMetadata — реальні токени від Gemini (не оцінка). Раніше
          // взагалі не прокидувались далі — бекенд не мав жодного способу
          // знати фактичну вартість запиту, тільки гадати по тарифній
          // таблиці. Формат полів — як у OpenAI (prompt_tokens/
          // completion_tokens), той самий, що вже природно повертають
          // Groq/Cerebras (вони OpenAI-сумісні) — єдиний формат для
          // будь-якого провайдера, з яким бекенду простіше рахувати.
          usage: {
            prompt_tokens: gData?.usageMetadata?.promptTokenCount ?? null,
            completion_tokens: gData?.usageMetadata?.candidatesTokenCount ?? null,
            total_tokens: gData?.usageMetadata?.totalTokenCount ?? null,
            cached_tokens: gData?.usageMetadata?.cachedContentTokenCount ?? null,
            thoughts_tokens: gData?.usageMetadata?.thoughtsTokenCount ?? null,
          },
        },
        providerUsed: 'gemini',
        keyIndex: i + 1
      };
    } catch (e) {
      lastError = 'Gemini network error on key #' + (i + 1) + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
      lastStatus = 502;
      keyStatuses.push('network_error');
      continue;
    }
  }
  if (!keyStatuses.length) return { ok: false, error: lastError, status: lastStatus };
  // Підсумок замість "тільки останній ключ": "5/5 keys failed: 503x5" або
  // "5/5 keys failed: 503x4, 429x1", щоб було видно одразу — валиться ОДИН
  // ключ, чи весь проєкт/квота (всі ключі з однаковим кодом).
  const counts = {};
  for (const s of keyStatuses) counts[s] = (counts[s] || 0) + 1;
  const breakdown = Object.entries(counts).map(([s, n]) => s + 'x' + n).join(', ');
  const bodies = Object.entries(bodyByStatus).map(([s, b]) => s + ': ' + b).join(' || ');
  lastError = keyStatuses.length + '/' + keys.length + ' keys failed (' + breakdown + ') model=' + model + '. Bodies: ' + bodies;
  return { ok: false, error: lastError, status: lastStatus };
}

// 25.10.2026, Олексій: отримав безкоштовний ключ OpenRouter і попросив
// додати його як РЕЗЕРВ для звичайного ТЕКСТОВОГО чату (не тільки для
// vision-перевірки Algebra Pack, де OPENROUTER_KEY вже використовується).
// Привід — Cerebras того тижня масово валився 402 payment_required
// (кредити закінчились), а Groq впирався в TPM-ліміт (8000) на довгих
// запитах class_assistant_chat — третього живого фолбека по факту не
// лишалось.
//
// 25.10.2026, за годину: перший реальний запит одразу зловив
// 'OpenRouter HTTP 404 ... "This model is unavailable for free. The paid
// version is available now"' — OpenRouter забрав free-слаг
// openai/gpt-oss-120b:free БЕЗ попередження (той самий паттерн, що вже
// ламав GEMINI_MODEL кілька разів). Тому тепер не один хардкод моделі, а
// СПИСОК кандидатів — якщо free-слаг у OpenRouter знову "згорить",
// наступний у списку підхопить замість повного падіння провайдера.
const OPENROUTER_FREE_MODELS = [
    'openrouter/free',   // ← добавить эту строку первой
  'openai/gpt-oss-120b:free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'deepseek/deepseek-chat-v3.1:free',
  'qwen/qwen-2.5-72b-instruct:free',
];

async function tryOpenRouterText(body, keys) {
  let lastError = null, lastStatus = null;
  for (let i = 0; i < keys.length; i++) {
    for (const model of OPENROUTER_FREE_MODELS) {
      try {
        const response = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + keys[i],
          },
          body: JSON.stringify({
            model,
            messages: body.messages,
            max_tokens: body.max_tokens ?? 1000,
            temperature: body.temperature ?? 0.5,
            response_format: { type: 'json_object' },
          }),
        });
        if (response.status === 429 || response.status >= 500) {
          lastError = 'OpenRouter HTTP ' + response.status + ' on key #' + (i + 1) + ' model ' + model;
          lastStatus = response.status;
          continue;
        }
        const data = await response.json().catch(() => null);
        const text = data?.choices?.[0]?.message?.content;
        if (!response.ok || !text) {
          lastError = 'OpenRouter HTTP ' + response.status + ' on key #' + (i + 1) + ' model ' + model;
          lastStatus = response.status >= 400 && response.status < 500 ? 502 : response.status;
          // 404 на цій моделі ("unavailable for free" тощо) — пробуємо
          // наступну модель з того самого ключа, а не одразу наступний ключ.
          if (response.status === 404) continue;
          break;
        }
        return { ok: true, data: { choices: [{ message: { content: text } }], usage: data.usage, model_used: data.model || model }, providerUsed: 'openrouter', keyIndex: i + 1 };
      } catch (e) {
        lastError = 'OpenRouter network error on key #' + (i + 1) + ' model ' + model + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
        lastStatus = 502;
        break;
      }
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

// Qwen2.5-VL-72B через OpenRouter (безкоштовний тір) — навмисно ІНШИЙ
// провайдер, не Gemini вдруге. Використовується як другий незалежний
// прохід у dual-pass верифікації Algebra Pack: якщо ОБИДВА проходи на
// Gemini синхронно помиляються в одному й тому ж місці (систематична
// помилка читання конкретного почерку), Gemini+Gemini не зловить
// розбіжність. Різний провайдер має інші "сліпі плями" — не гарантія,
// але знижує шанс саме синхронної помилки. OpenAI-сумісний API, тому
// формат запиту схожий на Groq/Cerebras, а не на Gemini.
async function tryQwenVision(body, keys) {
  const qMessages = body.messages || [];
  const images = Array.isArray(body.images) ? body.images : [];
  const openaiMessages = qMessages.map((m, idx) => {
    const isLastUser = m.role !== 'system' && idx === qMessages.length - 1;
    if (isLastUser && images.length) {
      const content = [{ type: 'text', text: m.content }];
      for (const img of images) {
        if (img && img.data) {
          content.push({ type: 'image_url', image_url: { url: `data:${img.mime_type || 'image/jpeg'};base64,${img.data}` } });
        }
      }
      return { role: m.role, content };
    }
    return { role: m.role, content: m.content };
  });

  let lastError = null, lastStatus = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      const qRes = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + keys[i],
        },
        body: JSON.stringify({
          model: 'qwen/qwen2.5-vl-72b-instruct:free',
          messages: openaiMessages,
          max_tokens: body.max_tokens ?? 1000,
          temperature: body.temperature ?? 0.5,
        }),
      });

      const qData = await qRes.json().catch(() => null);
      const text = qData?.choices?.[0]?.message?.content;

      if (qRes.status === 429 || qRes.status >= 500) {
        lastError = 'Qwen HTTP ' + qRes.status + ' on key #' + (i + 1);
        lastStatus = qRes.status;
        continue;
      }
      if (!qRes.ok || !text) {
        lastError = 'Qwen HTTP ' + qRes.status + ' on key #' + (i + 1);
        lastStatus = qRes.status >= 400 && qRes.status < 500 ? 502 : qRes.status;
        continue;
      }

      return {
        ok: true,
        data: { choices: [{ message: { content: text } }], usage: qData.usage || null, model_used: qData.model || 'qwen/qwen2.5-vl-72b-instruct:free' },
        providerUsed: 'qwen',
        keyIndex: i + 1
      };
    } catch (e) {
      lastError = 'Qwen network error on key #' + (i + 1) + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
      lastStatus = 502;
      continue;
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

// Pixtral (Mistral) — ПРЯМИЙ API, не через посередника типу OpenRouter.
// На відміну від безкоштовних моделей через OpenRouter (де training/logging
// треба явно вмикати навіть щоб просто скористатись безкоштовною моделлю),
// у Mistral є СПРАВЖНІЙ перемикач "не навчайся на моїх даних" у налаштуваннях
// консолі (console.mistral.ai → Privacy), який реально можна вимкнути, не
// втрачаючи доступ до безкоштовного тіру. Використовується як другий,
// ІНШИЙ від Gemini, незалежний прохід верифікації в Algebra Pack.
async function tryMistralVision(body, keys) {
  const mMessages = body.messages || [];
  const images = Array.isArray(body.images) ? body.images : [];
  const openaiMessages = mMessages.map((m, idx) => {
    const isLastUser = m.role !== 'system' && idx === mMessages.length - 1;
    if (isLastUser && images.length) {
      const content = [{ type: 'text', text: m.content }];
      for (const img of images) {
        if (img && img.data) {
          content.push({ type: 'image_url', image_url: `data:${img.mime_type || 'image/jpeg'};base64,${img.data}` });
        }
      }
      return { role: m.role, content };
    }
    return { role: m.role, content: m.content };
  });

  let lastError = null, lastStatus = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      const mRes = await fetchWithTimeout('https://api.mistral.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + keys[i],
        },
        body: JSON.stringify({
          // ВАЖЛИВО: pixtral-large-latest офіційно deprecated з 27.02.2026,
          // тому замінений на 'mistral-medium-3-5' (перевірено на
          // docs.mistral.ai, вересень 2026 — мультимодальна, 256K контекст).
          // Mistral і далі періодично перейменовує/об'єднує моделі — якщо
          // знову почнуться падіння, звір актуальну назву в console.mistral.ai.
          model: process.env.MISTRAL_VISION_MODEL || 'mistral-medium-3-5',
          messages: openaiMessages,
          max_tokens: body.max_tokens ?? 1000,
          temperature: body.temperature ?? 0.5,
        }),
      });

      const mData = await mRes.json().catch(() => null);
      const text = mData?.choices?.[0]?.message?.content;

      if (mRes.status === 429 || mRes.status >= 500) {
        lastError = 'Mistral HTTP ' + mRes.status + ' on key #' + (i + 1);
        lastStatus = mRes.status;
        continue;
      }
      if (!mRes.ok || !text) {
        lastError = 'Mistral HTTP ' + mRes.status + ' on key #' + (i + 1);
        lastStatus = mRes.status >= 400 && mRes.status < 500 ? 502 : mRes.status;
        continue;
      }

      return {
        ok: true,
        data: { choices: [{ message: { content: text } }], usage: mData.usage || null, model_used: mData.model || process.env.MISTRAL_VISION_MODEL || 'mistral-medium-3-5' },
        providerUsed: 'mistral',
        keyIndex: i + 1
      };
    } catch (e) {
      lastError = 'Mistral network error on key #' + (i + 1) + (e.name === 'AbortError' ? ' (timeout > ' + PROVIDER_TIMEOUT_MS + 'ms)' : ' (details omitted)');
      lastStatus = 502;
      continue;
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

async function tryGroqWhisper(audioBuffer, mimeType, keys, language) {
  let lastError = null, lastStatus = null;
  const ext = mimeType.includes('webm') ? 'webm'
    : mimeType.includes('mp4') ? 'mp4'
    : mimeType.includes('ogg') ? 'ogg'
    : mimeType.includes('wav') ? 'wav'
    : 'webm';
  for (let i = 0; i < keys.length; i++) {
    try {
      const form = new FormData();
      form.append('file', new Blob([audioBuffer], { type: mimeType }), 'audio.' + ext);
      form.append('model', 'whisper-large-v3-turbo');
      if (language) form.append('language', language);
      const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + keys[i] },
        body: form,
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = 'Groq Whisper HTTP ' + response.status + ' on key #' + (i + 1);
        lastStatus = response.status;
        continue;
      }
      const data = await response.json();
      if (!response.ok) {
        lastError = 'Groq Whisper HTTP ' + response.status + ' on key #' + (i + 1);
        lastStatus = response.status;
        continue;
      }
      return { ok: true, text: data.text || '', keyIndex: i + 1 };
    } catch (e) {
      lastError = 'Groq Whisper network error on key #' + (i + 1) + ' (details omitted)';
      continue;
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  const secret = process.env.QG_PROXY_SECRET;
  if (secret) {
    const incoming = typeof req.headers['x-qg-internal'] === 'string' ? req.headers['x-qg-internal'] : '';
    const expected = Buffer.from(secret), supplied = Buffer.from(incoming);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      res.status(403).json({error:'server_access_required'}); return;
    }
  }


  // Всё оборачиваем в try/catch, чтобы вместо "тихого" сбоя платформы
  // (который клиент видит как непонятный 404) всегда возвращался
  // осмысленный JSON с текстом ошибки.
  try {
    let parsedBody = req.body;
    if (typeof parsedBody === 'string') {
      try {
        parsedBody = JSON.parse(parsedBody);
      } catch (e) {
        res.status(400).json({ error: 'Invalid JSON body' });
        return;
      }
    }
    if (!parsedBody || typeof parsedBody !== 'object') {
      res.status(400).json({ error: 'Missing or invalid JSON body' });
      return;
    }

    // Транскрипція диктовки (Groq Whisper) — окрема гілка, не chat-completion.
    // Фронтенд шле base64-аудіо замість messages, коли учень натиснув "стоп"
    // на мікрофоні: живий Web Speech API вже показав текст одразу, а тут ми
    // підмінюємо його на точнішу версію від Whisper.
    if (parsedBody.audio_base64) {
      const groqKeys = loadKeys('GROQ_KEY');
      if (!groqKeys.length) {
        res.status(500).json({ error: 'No Groq keys configured for transcription' });
        return;
      }
      let audioBuffer;
      try {
        audioBuffer = Buffer.from(parsedBody.audio_base64, 'base64');
      } catch (e) {
        res.status(400).json({ error: 'Invalid audio_base64' });
        return;
      }
      if (!audioBuffer.length) {
        res.status(400).json({ error: 'Empty audio' });
        return;
      }
      const mimeType = parsedBody.mime_type || 'audio/webm';
      const language = parsedBody.language || undefined;
      const result = await tryGroqWhisper(audioBuffer, mimeType, groqKeys, language);
      if (result.ok) {
        res.status(200).json({ text: result.text, provider_used:'groq', model_used:'whisper-large-v3-turbo' });
        return;
      }
      let statusToClient = result.status || 500;
      if (statusToClient === 404) statusToClient = 502;
      res.status(statusToClient).json({ error: 'Transcription failed: ' + (result.error || 'unknown') });
      return;
    }

    const groqKeys = loadKeys('GROQ_KEY');
    const geminiKeys = loadKeys('GEMINI_KEY').length ? loadKeys('GEMINI_KEY') : (process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : []);
    const cerebrasKeys = loadKeys('CEREBRAS_KEY').length ? loadKeys('CEREBRAS_KEY') : (process.env.CEREBRAS_API_KEY ? [process.env.CEREBRAS_API_KEY] : []);
    const openrouterKeys = loadKeys('OPENROUTER_KEY').length ? loadKeys('OPENROUTER_KEY') : (process.env.OPENROUTER_API_KEY ? [process.env.OPENROUTER_API_KEY] : []);
    const mistralKeys = loadKeys('MISTRAL_KEY').length ? loadKeys('MISTRAL_KEY') : (process.env.MISTRAL_API_KEY ? [process.env.MISTRAL_API_KEY] : []);

    console.log('[ai.js] keys loaded — groq:', groqKeys.length, 'gemini:', geminiKeys.length, 'cerebras:', cerebrasKeys.length, 'openrouter:', openrouterKeys.length, 'mistral:', mistralKeys.length);

    if (groqKeys.length === 0 && geminiKeys.length === 0 && cerebrasKeys.length === 0) {
      res.status(500).json({ error: 'No AI provider keys configured on server' });
      return;
    }

    const priority = parsedBody.priority === 'quality_deep' ? 'quality_deep' : parsedBody.priority === 'quality' ? 'quality' : 'speed';
    const { priority: _drop, ...bodyForProviders } = parsedBody;

    // Groq (llama/gpt-oss) і Cerebras тут не приймають зображення — якщо
    // прийшли images, немає сенсу спочатку бити в них і чекати provider
    // fail, одразу йдемо в Gemini. Якщо в Gemini немає ключів — чесна
    // помилка, а не мовчазна текстова "перевірка" без фото.
    const hasImages = Array.isArray(bodyForProviders.images) && bodyForProviders.images.length > 0;
    if (hasImages && geminiKeys.length === 0 && openrouterKeys.length === 0 && mistralKeys.length === 0) {
      res.status(500).json({ error: 'Image input requires Gemini, Mistral or OpenRouter API key, none configured on server' });
      return;
    }

    // model: 'mistral-vision' — ВИМКНЕНО ЗНОВУ (23 вер. 2026): тест показав
    // хибну знахідку ("slouching" нібито відсутнє в тексті, хоча воно там
    // дослівно є) — вчитель попросив прибрати Mistral. ВАЖЛИВО: сама ця
    // знахідка НЕ доведено, що від Mistral (second_pass міг впасти на
    // Mistral і піти на Gemini-fallback, тому винуватець невідомий), і
    // йдемо одразу на Gemini без спроби Mistral.
    // model: 'qwen-vision' лишається доступним про запас, якщо колись
    // знадобиться повернутись до нього.
    const providers = ['mistral-vision', 'gemini-text'].includes(bodyForProviders.model)
      ? [{ name: 'gemini', fn: tryGemini, keys: geminiKeys }]
      : bodyForProviders.model === 'qwen-vision'
      ? [{ name: 'qwen', fn: tryQwenVision, keys: openrouterKeys }, { name: 'gemini', fn: tryGemini, keys: geminiKeys }]
      : hasImages
      ? [{ name: 'gemini', fn: tryGemini, keys: geminiKeys }]
      // ТИМЧАСОВО (4 вер. 2026, після масового збою Gemini API 3 вер.):
      // "quality" (за замовчуванням у вчителя, перемикач ВИМКНЕНО) —
      // Cerebras ПЕРШИЙ. У Cerebras модель захардкожена на llama-3.3-70b
      // (звичайна, НЕ reasoning-модель — саме та швидка "ллама", на якій
      // тести раніше створювались за 10-14с). Простіші, менш нюансовані
      // питання — свідомий компроміс.
      // "quality_deep" (перемикач "Якісніше (довше)" УВІМКНЕНО вчителем) —
      // Groq (gpt-oss-120b, reasoning) ПЕРШИЙ — довше "думає", але якісніше
      // формулює/перевіряє питання. Gemini лишається останнім в обох
      // режимах, поки не стабілізується після збою.
      : priority === 'quality_deep'
      ? [{ name: 'groq', fn: tryGroq, keys: groqKeys }, { name: 'cerebras', fn: tryCerebras, keys: cerebrasKeys }, { name: 'gemini', fn: tryGemini, keys: geminiKeys }, { name: 'openrouter', fn: tryOpenRouterText, keys: openrouterKeys }]
      : priority === 'quality'
      ? [{ name: 'cerebras', fn: tryCerebras, keys: cerebrasKeys }, { name: 'groq', fn: tryGroq, keys: groqKeys }, { name: 'gemini', fn: tryGemini, keys: geminiKeys }, { name: 'openrouter', fn: tryOpenRouterText, keys: openrouterKeys }]
      : [{ name: 'groq', fn: tryGroq, keys: groqKeys }, { name: 'cerebras', fn: tryCerebras, keys: cerebrasKeys }, { name: 'gemini', fn: tryGemini, keys: geminiKeys }, { name: 'openrouter', fn: tryOpenRouterText, keys: openrouterKeys }];

    let lastResult = null;
    // Олексій, QA 19.10.2026: клас-асистент падав з "All providers failed.
    // Last error: Gemini HTTP 503 on key #5" — і цей фінальний текст
    // показував ЛИШЕ помилку ОСТАННЬОГО провайдера в ланцюжку. Якщо перед
    // Gemini вже впали Groq і Cerebras (інакше до Gemini справа б не
    // дійшла), їхні справжні помилки просто викидались — діагностувати
    // "чому саме цей запит не йде через Groq, хоча інші запити йдуть"
    // було неможливо без ручного відтворення. Тепер збираємо помилку
    // КОЖНОГО реально спробуваного провайдера.
    const attemptedErrors = [];
    for (const p of providers) {
      if (!p.keys.length) continue;
      console.log('[ai.js] trying provider:', p.name);
      const result = await p.fn(bodyForProviders, p.keys);
      if (result.ok) {
        res.setHeader('X-Provider-Used', result.providerUsed);
        res.setHeader('X-Key-Index', String(result.keyIndex));
        // provider_used прямо в тілі відповіді — заголовки читати з
        // requests.Response складніше й легше забути, ніж просто взяти
        // поле з JSON, який бекенд і так уже парсить.
        res.status(200).json({ ...result.data, provider_used: result.providerUsed });
        return;
      }
      console.log('[ai.js] provider failed:', p.name, result.error);
      attemptedErrors.push(p.name + ': ' + (result.error || 'unknown'));
      lastResult = result;
    }

    // ВАЖНО: НИКОГДА не пробрасываем 404 клиенту как есть — на нашем
    // роуте 404 означает ровно одно: "такого пути не существует". Если
    // последний провайдер вернул 404 (например, модель у него отключена),
    // это чужая ошибка, а не наша — превращаем в 502, чтобы не путать
    // с "роут не найден" на фронте.
    let statusToClient = lastResult?.status || 500;
    if (statusToClient === 404) statusToClient = 502;

    res.status(statusToClient).json({
      error: 'All providers failed. ' + (attemptedErrors.length
        ? attemptedErrors.join(' | ')
        : 'No provider had keys configured for this request.'),
    });
  } catch (e) {
    console.error('[ai.js] UNCAUGHT ERROR:', e?.name || 'Error');
    res.status(500).json({ error: 'Unhandled server error' });
  }
}





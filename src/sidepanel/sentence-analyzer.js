import { qwenChatConfig } from '../shared/qwen.js';
import { isLocalUrl } from '../shared/storage.js';
import { ANALYZER_ENGINES, getTargetLangInfo } from '../shared/constants.js';

function normalizeChatEndpoint(baseUrl) {
  const clean = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

/**
 * Resolve which OpenAI-compatible endpoint/key/model to use for sentence analysis.
 * Priority: dedicated analyzer settings -> translator API settings -> OpenAI Realtime API key -> null
 */
export function resolveOpenAIConfig(settings) {
  if (!settings) return null;
  if (settings.analyzerEngine === ANALYZER_ENGINES.QWEN) {
    const cfg = qwenChatConfig(settings,'qwenAnalyze');
    return cfg.apiKey ? cfg : null;
  }

  const analyzeUrl = (settings.analyzeBaseUrl || '').trim();
  const analyzeKey = (settings.analyzeApiKey || '').trim();
  const analyzeModel = (settings.analyzeModel || 'gpt-4o-mini').trim();

  if (settings.analyzerEngine === ANALYZER_ENGINES.OPENAI_COMPAT) {
    if (analyzeKey || isLocalUrl(analyzeUrl)) {
      return {
        endpoint: normalizeChatEndpoint(analyzeUrl || 'https://api.openai.com/v1'),
        apiKey: analyzeKey,
        model: analyzeModel || 'gpt-4o-mini',
        label: analyzeModel || '自定义模型',
      };
    }
  }

  if (settings.analyzerEngine === ANALYZER_ENGINES.OPENAI_COMPAT) return null;

  // Dedicated analyzer key/local URL
  if (analyzeKey || (analyzeUrl && isLocalUrl(analyzeUrl))) {
    return {
      endpoint: normalizeChatEndpoint(analyzeUrl || 'https://api.openai.com/v1'),
      apiKey: analyzeKey,
      model: analyzeModel || 'gpt-4o-mini',
      label: analyzeModel || '自定义模型',
    };
  }

  // Reuse translator OpenAI-compatible config
  const transUrl = (settings.translateBaseUrl || '').trim();
  const transKey = (settings.translateApiKey || '').trim();
  const transModel = (settings.translateModel || 'gpt-4o-mini').trim();
  if (transKey || (transUrl && isLocalUrl(transUrl))) {
    return {
      endpoint: normalizeChatEndpoint(transUrl || 'https://api.openai.com/v1'),
      apiKey: transKey,
      model: transModel || 'gpt-4o-mini',
      label: transModel || '翻译模型',
    };
  }

  // Reuse OpenAI Realtime API key (if configured)
  const oaiRtKey = (settings.openaiRealtimeApiKey || '').trim();
  const oaiRtUrl = (settings.openaiRealtimeBaseUrl || 'https://api.openai.com/v1').trim();
  if (oaiRtKey) {
    return {
      endpoint: normalizeChatEndpoint(oaiRtUrl),
      apiKey: oaiRtKey,
      model: 'gpt-4o-mini',
      label: 'gpt-4o-mini',
    };
  }

  return null;
}

function buildPrompts({ sentence, translation, prevSentence, nextSentence, sourceLang, targetLang }) {
  const explainLang = getTargetLangInfo(targetLang || 'zh-Hans')?.label || '简体中文';

  const systemPrompt = `你是一位专业且擅长通俗讲解的语言学习导师。请针对用户提供的一句视频/音频字幕，使用${explainLang}对其中的【核心词汇与短语】和【句型与语法结构】进行精准拆解。

要求：
1. 严格只输出一个合法 JSON 对象，不要包含任何 Markdown 代码块以外的解释文字。
2. JSON 结构必须为：
{
  "summary": "1-2句简明总结：该句在语境中的核心意思、语气或口语习惯",
  "vocabulary": [
    {
      "word": "原句中的关键词/短语/固定搭配",
      "phonetic": "读音或音标（见下方第6条规则）",
      "pos": "词性或短语类型（如 v. / n. / adj. / 短语）",
      "jlpt": "日语词汇的 JLPT 估计等级，仅填 N5、N4、N3、N2、N1 之一或空字符串",
      "meaning": "结合当前语境的准确释义",
      "note": "常见搭配、变形或记忆小贴士（可选，简短）"
    }
  ],
  "grammar": [
    {
      "point": "语法点或句型名称（如 定语从句 / 现在完成时 / 省略结构）",
      "excerpt": "原句中对应的片段",
      "reading": "当 excerpt 含日语汉字时的平假名读音；否则留空字符串",
      "explanation": "通俗清晰的语法结构拆解与用法说明"
    }
  ]
}
3. vocabulary 精选 2~6 个最有学习价值的词或短语（忽略过于基础的 the/a/is 等，除非构成特殊搭配）。
4. grammar 提炼 1~4 个最关键的句型/时态/从句/口语省略结构。
5. 仅为日语词条估计 JLPT 难度，按原形和语境义判断，N5 最基础、N1 最难。无法可靠判断、非日语词、专名或没有明确等级的组合短语请将 jlpt 留空。不要把语法等级当成词汇等级。
6. 【读音与发音标注规则（务必严格遵守）】：
   - 日语汉字：只要 vocabulary 的 word 或 grammar 的 excerpt 包含日语汉字，必须在 phonetic / reading 字段中给出完整的**平假名（ひらがな）读音**（例如：word 为 "確認" 时 phonetic 填 "かくにん"；word 为 "無理をする" 时 phonetic 填 "むりをする"；excerpt 为 "確認しておく" 时 reading 填 "かくにんしておく"）。不要用罗马音替代平假名；若 note 或 explanation 中提到其他日语汉字词，也在词后用括号标注平假名，如「準備（じゅんび）」。
   - 英语等其他外语：phonetic 填写国际音标（如 "/ˈɡræntɪd/"），无则留空字符串 ""。
   - 中文内容：**绝对不要标注中文拼音（汉语拼音）**！如果原句或词条是中文，phonetic 和 reading 一律留空字符串 ""，且全文任何字段都不要出现汉语拼音。`;

  const lines = [];
  if (sourceLang && sourceLang !== 'auto') lines.push(`字幕源语言参考：${sourceLang}`);
  if (prevSentence) lines.push(`上一句语境：${prevSentence}`);
  lines.push(`待分析字幕原句：${sentence}`);
  if (translation) lines.push(`参考译文：${translation}`);
  if (nextSentence) lines.push(`下一句语境：${nextSentence}`);

  return {
    systemPrompt,
    userPrompt: lines.join('\n'),
  };
}

function isLikelyChinesePinyinForChineseWord(word, phonetic, sourceLang) {
  if (!phonetic) return false;
  // Never strip if phonetic contains Japanese Hiragana or Katakana
  if (/[\u3040-\u30FF]/.test(phonetic)) return false;
  // Never strip IPA wrapped in /.../ or [...]
  if (/^[/[].*[/\]]$/.test(phonetic.trim())) return false;
  const wordHasCjk = /[\u4E00-\u9FFF]/.test(word || '');
  const wordHasKana = /[\u3040-\u30FF]/.test(word || '');
  if (!wordHasCjk || wordHasKana) return false;
  const isZhSource = typeof sourceLang === 'string' && sourceLang.toLowerCase().startsWith('zh');
  const hasPinyinToneMark = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(phonetic);
  return isZhSource || hasPinyinToneMark;
}

function jlptLevel(value, sourceLang, sentence, word, reading) {
  const source = (sourceLang || '').toLowerCase().split('-')[0];
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
  if (source !== 'ja' && !((!source || source === 'auto') && kana.test(sentence + word + reading))) return '';
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word)) return '';
  const label = String(value || '').normalize('NFKC').trim().toUpperCase();
  const match = /^(?:JLPT\s*)?N\s*([1-5])$/.exec(label);
  return match ? 'N' + match[1] : '';
}

/**
 * Robustly parse structured JSON from model output, tolerating code fences or minor wrapping text.
 */
export function parseAnalysisOutput(rawText, { sourceLang = '', sentence = '' } = {}) {
  const cleaned = (rawText || '').trim();
  if (!cleaned) {
    return { summary: '', vocabulary: [], grammar: [], rawFallback: '' };
  }

  let candidate = cleaned;
  const fenceMatch = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  }

  // Extract outermost JSON object if extra prose surrounds it
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object') {
      const vocabulary = Array.isArray(parsed.vocabulary)
        ? parsed.vocabulary
            .filter((v) => v && (v.word || v.meaning))
            .map((v) => {
              const word = String(v.word || '').trim();
              let phonetic = String(v.phonetic || '').trim();
              if (isLikelyChinesePinyinForChineseWord(word, phonetic, sourceLang)) {
                phonetic = '';
              }
              return {
                word,
                phonetic,
                jlpt: jlptLevel(v.jlpt, sourceLang, sentence, word, phonetic),
                pos: String(v.pos || '').trim(),
                meaning: String(v.meaning || '').trim(),
                note: String(v.note || '').trim(),
              };
            })
        : [];

      const grammar = Array.isArray(parsed.grammar)
        ? parsed.grammar
            .filter((g) => g && (g.point || g.explanation))
            .map((g) => {
              const excerpt = String(g.excerpt || '').trim();
              let reading = String(g.reading || '').trim();
              if (isLikelyChinesePinyinForChineseWord(excerpt, reading, sourceLang)) {
                reading = '';
              }
              return {
                point: String(g.point || '').trim(),
                excerpt,
                reading,
                explanation: String(g.explanation || '').trim(),
              };
            })
        : [];

      const summary = String(parsed.summary || '').trim();
      if (summary || vocabulary.length > 0 || grammar.length > 0) {
        return { summary, vocabulary, grammar, rawFallback: '' };
      }
    }
  } catch {
    // Fall through to raw text rendering
  }

  return {
    summary: '',
    vocabulary: [],
    grammar: [],
    rawFallback: cleaned,
  };
}

export function formatAnalysisAsMarkdown(sentence, translation, data) {
  const out = [`### 句子分析`, `> ${sentence}`];
  if (translation) out.push(`> ${translation}`);
  out.push('');

  if (data.rawFallback) {
    out.push(data.rawFallback);
    return out.join('\n');
  }

  if (data.summary) {
    out.push(`**句意与表达**：${data.summary}`, '');
  }

  if (data.vocabulary?.length > 0) {
    out.push('**核心词汇与短语**：');
    for (const v of data.vocabulary) {
      const parts = [
        `**${v.word}**`,
        v.phonetic ? `\`${v.phonetic}\`` : '',
        v.jlpt ? "[JLPT 估计 " + v.jlpt + "]" : "",
        v.pos ? `(${v.pos})` : '',
        v.meaning ? `— ${v.meaning}` : '',
        v.note ? `；${v.note}` : '',
      ].filter(Boolean);
      out.push(`- ${parts.join(' ')}`);
    }
    out.push('');
  }

  if (data.grammar?.length > 0) {
    out.push('**句型与语法**：');
    for (const g of data.grammar) {
      const excerptPart = g.excerpt
        ? g.reading
          ? `\`${g.excerpt}\`（${g.reading}）`
          : `\`${g.excerpt}\``
        : '';
      const head = excerptPart ? `**${g.point}**（${excerptPart}）` : `**${g.point}**`;
      out.push(`- ${head}：${g.explanation}`);
    }
  }

  return out.join('\n').trim();
}

async function analyzeViaOpenAI(config, prompts, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const body = {
    model: config.model,
    temperature: 0.25,
    max_tokens: 900,
    messages: [
      { role: 'system', content: prompts.systemPrompt },
      { role: 'user', content: prompts.userPrompt },
    ],
  };

  if (config.qwen) {
    body.enable_thinking = false;
    body.response_format = {type:'json_object'};
    body.max_tokens = 2048;
  }
  const started = performance.now();
  const res = await fetch(config.endpoint, { redirect: 'error',
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    if (config.qwen) throw Error('千问AI分析 HTTP ' + res.status + '，请检查地域、密钥、模型和额度');
    let detail = '';
    try {
      const j = await res.json();
      detail = j?.error?.message || JSON.stringify(j);
    } catch {
      detail = await res.text().catch(() => '');
    }
    throw new Error(`AI 分析请求失败 (HTTP ${res.status})${detail ? `: ${detail.slice(0, 140)}` : ''}`);
  }

  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content || '';
  if (!content.trim()) {
    throw new Error('模型返回内容为空，请重试或检查模型配置。');
  }
  return {
    rawText: content,
    providerLabel: config.label,
    requestMs: Math.round(performance.now() - started),
  };
}

async function analyzeViaChromeBuiltin(prompts, onModelProgress) {
  if (typeof globalThis.LanguageModel === 'undefined') {
    throw new Error('CURRENT_NO_CHROME_LM');
  }

  const avail = await globalThis.LanguageModel.availability();
  if (avail === 'unavailable') {
    throw new Error('CURRENT_NO_CHROME_LM');
  }

  const taskKey = 'gemini-nano';
  const isDl = avail === 'downloadable' || avail === 'downloading';

  onModelProgress?.({
    kind: 'lm',
    key: taskKey,
    phase: isDl ? 'downloading' : 'loading',
    percent: isDl ? 0 : null,
    label: 'Chrome 端侧语言模型 (Gemini Nano)',
    detail: isDl
      ? '正在下载 Chrome 端侧 AI 模型（首次可能需几分钟）...'
      : '正在加载 Chrome 端侧 AI 模型进行词汇语法分析...',
  });

  let session;
  try {
    session = await globalThis.LanguageModel.create({
      initialPrompts: [{ role: 'system', content: prompts.systemPrompt }],
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          const ratio = e.total && e.total > 0 ? e.loaded / e.total : e.loaded || 0;
          const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
          onModelProgress?.({
            kind: 'lm',
            key: taskKey,
            phase: pct >= 100 ? 'loading' : 'downloading',
            percent: pct,
            label: 'Chrome 端侧语言模型 (Gemini Nano)',
            detail:
              pct >= 100
                ? '下载完成，正在加载 Chrome 端侧模型...'
                : `正在下载 Chrome 端侧 AI 模型 · ${pct}%`,
          });
        });
      },
    });

    const content = await session.prompt(prompts.userPrompt);
    onModelProgress?.({
      kind: 'lm',
      key: taskKey,
      phase: 'ready',
      percent: 100,
      label: 'Chrome 端侧语言模型 (Gemini Nano)',
      detail: '分析完成',
    });
    return {
      rawText: content || '',
      providerLabel: 'Chrome 端侧 AI',
    };
  } catch (err) {
    onModelProgress?.({
      kind: 'lm',
      key: taskKey,
      phase: 'error',
      percent: null,
      label: 'Chrome 端侧语言模型 (Gemini Nano)',
      detail: err?.message || '加载失败',
    });
    throw err;
  } finally {
    try {
      session?.destroy?.();
    } catch {}
  }
}

/**
 * Analyze a subtitle sentence for vocabulary & grammar.
 */
export async function analyzeSubtitleSentence({
  sentence,
  translation,
  prevSentence,
  nextSentence,
  settings,
  signal,
  onModelProgress,
}) {
  const clean = (sentence || '').trim();
  if (!clean) {
    throw new Error('该条字幕没有可分析的原文内容。');
  }

  const sourceLang = settings?.sourceLang || '';
  const prompts = buildPrompts({
    sentence: clean,
    translation,
    prevSentence,
    nextSentence,
    sourceLang,
    targetLang: settings?.targetLang || 'zh-Hans',
  });

  const mode = settings?.analyzerEngine || ANALYZER_ENGINES.AUTO;

  if (mode === ANALYZER_ENGINES.CHROME_BUILTIN) {
    try {
      const res = await analyzeViaChromeBuiltin(prompts, onModelProgress);
      return {
        data: parseAnalysisOutput(res.rawText, { sourceLang, sentence:clean }),
        providerLabel: res.providerLabel,
      };
    } catch (err) {
      if (err?.message === 'CURRENT_NO_CHROME_LM') {
        throw new Error(
          '当前 Chrome 未启用内置端侧语言模型（LanguageModel / Gemini Nano）。请在「设置 → AI 词汇与语法分析」中配置千问AI / OpenAI / DeepSeek / 本地 Ollama 接口。'
        );
      }
      throw err;
    }
  }

  const openaiConfig = resolveOpenAIConfig(settings);

  if (mode === ANALYZER_ENGINES.QWEN && !openaiConfig) throw Error('请先授权千问AI分析地址并填写 API Key');
  if (mode === ANALYZER_ENGINES.OPENAI_COMPAT || mode === ANALYZER_ENGINES.QWEN) {
    if (!openaiConfig) {
      throw new Error(
        '尚未配置分析 API Key。请前往「设置 → AI 词汇与语法分析」填写千问AI / OpenAI / DeepSeek / 本地 Ollama 配置。'
      );
    }
    const res = await analyzeViaOpenAI(openaiConfig, prompts, signal);
    return {
      data: parseAnalysisOutput(res.rawText, { sourceLang, sentence:clean }),
      providerLabel: res.providerLabel,
      requestMs: res.requestMs,
    };
  }

  // AUTO mode: prefer configured OpenAI-compatible API first, otherwise try Chrome built-in LanguageModel
  if (openaiConfig) {
    const res = await analyzeViaOpenAI(openaiConfig, prompts, signal);
    return {
      data: parseAnalysisOutput(res.rawText, { sourceLang, sentence:clean }),
      providerLabel: res.providerLabel,
      requestMs: res.requestMs,
    };
  }

  try {
    const res = await analyzeViaChromeBuiltin(prompts, onModelProgress);
    return {
      data: parseAnalysisOutput(res.rawText, { sourceLang, sentence:clean }),
      providerLabel: res.providerLabel,
      requestMs: res.requestMs,
    };
  } catch (err) {
    if (err?.message === 'CURRENT_NO_CHROME_LM') {
      throw new Error(
        '尚未配置 AI 分析接口，且当前 Chrome 未开启端侧 Gemini Nano。请前往「设置 → AI 词汇与语法分析」填写千问AI / OpenAI / DeepSeek Key 或选择本地 Ollama。'
      );
    }
    throw err;
  }
}

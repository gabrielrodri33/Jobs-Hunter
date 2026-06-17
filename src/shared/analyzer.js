/**
 * @module analyzer
 * @description Análise de compatibilidade de vagas e projetos via OpenRouter (modelos gratuitos).
 * Aplica pré-filtro local sem IA antes de chamar o LLM e processa em lotes de 10.
 */

import { JOB_ANALYZER_PROMPT, FREELANCE_ANALYZER_PROMPT } from './profile.js'
import { callLlm, getModelChain, cleanJsonString } from './llm.js'
import { prefilterItems } from './prefilter.js'
import { sleep } from './utils.js'

// Número de itens por chamada ao LLM — lotes pequenos evitam JSON truncado
// pelo limite de tokens de saída dos modelos free
const BATCH_SIZE = 5

// Descrições longas estouram contexto sem melhorar a análise
const MAX_DESCRIPTION_CHARS = 1200

// Pausa adicional entre lotes (o llm.js já aplica throttle de 3s por chamada)
const BATCH_DELAY_MS = 1000

/**
 * Tenta recuperar os objetos completos de um array JSON truncado no meio.
 * Corta no fechamento do último objeto completo e fecha o array.
 * @param {string} s - String JSON possivelmente truncada (já limpa de markdown).
 * @returns {Object[]|null} Array recuperado ou null se irrecuperável.
 */
function trySalvageTruncatedArray(s) {
  if (!s.startsWith('[')) return null
  const lastBrace = s.lastIndexOf('}')
  if (lastBrace === -1) return null
  try {
    const parsed = JSON.parse(s.slice(0, lastBrace + 1) + ']')
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null
  } catch {
    return null
  }
}

/**
 * Chama o LLM e faz parse do JSON com 1 retry no mesmo modelo em caso de JSON inválido,
 * antes de cair para o próximo modelo da cadeia de fallback.
 * @param {string[]} models - Cadeia de modelos.
 * @param {string} system - System prompt.
 * @param {string} user - Mensagem do usuário.
 * @returns {Promise<Object[]>} Array JSON parseado.
 */
async function callAndParse(models, system, user) {
  for (let i = 0; i < models.length; i++) {
    const model = models[i]

    // Até 2 tentativas no mesmo modelo para JSON inválido
    for (let attempt = 0; attempt < 2; attempt++) {
      let text, usedModel
      try {
        const result = await callLlm({ models: [model], system, user })
        text = result.text
        usedModel = result.model
      } catch (err) {
        // Modelo falhou em nível de API — vai para o próximo
        console.log(`  [PARSE] ${model} erro de API (tentativa ${attempt + 1}/2): ${err.message}`)
        break
      }

      const cleaned = cleanJsonString(text)
      try {
        const parsed = JSON.parse(cleaned)
        // Se retornou objeto com array dentro (ex: {"results": [...]})
        if (!Array.isArray(parsed)) {
          const inner = Object.values(parsed).find(Array.isArray)
          if (inner) return inner
        }
        return Array.isArray(parsed) ? parsed : [parsed]
      } catch {
        const salvaged = trySalvageTruncatedArray(cleaned)
        if (salvaged) {
          console.log(`  [PARSE] JSON truncado de ${usedModel} — recuperados ${salvaged.length} itens`)
          return salvaged
        }
        console.log(`  [PARSE] JSON inválido de ${usedModel} (tentativa ${attempt + 1}/2):`)
        console.log(`  [PARSE] Início (500): ${text.slice(0, 500)}`)
        console.log(`  [PARSE] Fim (200): ${text.slice(-200)}`)
      }
    }

    if (i < models.length - 1) {
      console.log(`  [PARSE] Caindo para o próximo modelo: ${models[i + 1]}`)
    }
  }
  throw new Error('Nenhum modelo retornou JSON válido')
}

/**
 * Analisa um array de vagas ou projetos e retorna scores de compatibilidade.
 * Aplica pré-filtro local antes do LLM e processa em lotes de BATCH_SIZE itens.
 *
 * @param {Object[]} items - Vagas (job) ou projetos (freelance) a analisar.
 * @param {'job'|'freelance'} type - Tipo de análise — define o system prompt usado.
 * @returns {Promise<{results: Object[], usage: {inputTokens: number, outputTokens: number, costUsd: number, prefilteredOut: number, analyzedCount: number}}>}
 */
export async function analyzeItems(items, type) {
  const systemPrompt = type === 'job' ? JOB_ANALYZER_PROMPT : FREELANCE_ANALYZER_PROMPT
  const models = getModelChain('analyzer')

  // ── 0. Smoke test: verifica se o OpenRouter responde antes dos batches ─────
  console.log(`  [LLM] Testando conexão OpenRouter com modelo: ${models[0]}`)
  try {
    const { text, model: m } = await callLlm({
      models: [models[0]],
      system: 'Responda apenas com o número 1.',
      user: '1+0=?',
      maxTokens: 10
    })
    console.log(`  [LLM] Smoke test OK — modelo: ${m} | resposta: ${JSON.stringify(text)}`)
  } catch (err) {
    console.log(`  [LLM] Smoke test FALHOU: ${err.message}`)
    throw new Error(`OpenRouter inacessível antes dos batches: ${err.message}`)
  }

  // ── 1. Pré-filtro local sem IA ─────────────────────────────────────────────
  const { kept: keptRaw, removed } = prefilterItems(items, type)

  // Trunca descrições longas para economizar contexto
  const kept = keptRaw.map(item => ({
    ...item,
    description: (item.description ?? '').slice(0, MAX_DESCRIPTION_CHARS)
  }))

  const results = []

  // ── 2. Processa em lotes ───────────────────────────────────────────────────
  for (let i = 0; i < kept.length; i += BATCH_SIZE) {
    const batch = kept.slice(i, i + BATCH_SIZE)
    const batchNum = Math.floor(i / BATCH_SIZE) + 1
    const totalBatches = Math.ceil(kept.length / BATCH_SIZE)

    console.log(`  📊 Batch ${batchNum}/${totalBatches} — ${batch.length} itens`)

    try {
      const parsed = await callAndParse(
        models,
        systemPrompt,
        `Analise os seguintes ${batch.length} itens e responda APENAS com um array JSON válido, sem markdown:\n\n${JSON.stringify(batch)}`
      )
      results.push(...parsed)
    } catch (err) {
      console.error(`  ❌ Erro no batch ${batchNum}: ${err.message}`)
    }

    if (i + BATCH_SIZE < kept.length) {
      await sleep(BATCH_DELAY_MS)
    }
  }

  // Modelos free do OpenRouter — custo zero; campos de token mantidos por compatibilidade
  return {
    results,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      prefilteredOut: removed,
      analyzedCount: kept.length
    }
  }
}

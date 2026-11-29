import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../..')
const content = readFileSync(path.join(root, 'public/agent-content.js'), 'utf8')
const worker = readFileSync(path.join(root, 'public/offscreen.js'), 'utf8')
const transformerBundle = readFileSync(
  path.join(root, 'public/transformers/transformers.web.min.js'),
  'utf8',
)
const manifest = JSON.parse(readFileSync(path.join(root, 'public/manifest.json'), 'utf8')) as {
  permissions: string[]
}
const modelConfig = JSON.parse(readFileSync(
  path.join(root, 'public/models/onnx-community/bert-base-NER-ONNX/config.json'),
  'utf8',
)) as { id2label: Record<string, string> }
const modelPath = path.join(
  root,
  'public/models/onnx-community/bert-base-NER-ONNX/onnx/model_quantized.onnx',
)

function loadPersonSpanCollector() {
  const start = worker.indexOf('function collectPersonSpans(text, tokens) {')
  const end = worker.indexOf('\nasync function runPersonNer', start)
  if (start < 0 || end < 0) throw new Error('local NER span collector was not found')
  return new Function(`${worker.slice(start, end)}; return collectPersonSpans;`)() as (
    text: string,
    tokens: Array<Record<string, unknown>>,
  ) => Array<{ text: string; score: number }>
}

describe('local person NER privacy boundary', () => {
  it('uses a packaged ONNX model and runs only in the offscreen extension document', () => {
    expect(statSync(modelPath).size).toBeGreaterThan(100_000_000)
    expect(worker).toContain('BertForTokenClassification.from_pretrained(NER_MODEL_ID')
    expect(worker).toContain("chrome.runtime.onMessage.addListener")
    expect(worker).toContain("env.allowRemoteModels = false")
    expect(worker).toContain("env.localModelPath = chrome.runtime.getURL('models/')")
    expect(worker).toContain('env.useBrowserCache = false')
    expect(Object.values(modelConfig.id2label)).toContain('B-PER')
    expect(Object.values(modelConfig.id2label)).toContain('I-PER')
  })

  it('keeps the existing CLIP tokenizer and the BERT NER classes in the browser bundle', () => {
    expect(transformerBundle).toContain('as AutoTokenizer')
    expect(transformerBundle).toContain('as BertTokenizer')
    expect(transformerBundle).toContain('as BertForTokenClassification')
  })

  it('passes page text only over the extension runtime bridge and redacts returned people locally', () => {
    expect(content).toContain("type: 'AGENT_NER_SCAN', text")
    expect(content).toContain('await prepareLocalNameEntities()')
    expect(content).toContain("surrogate('NAME', value)")
    expect(content).toContain("observation.name_ner = {")
    expect(content).not.toContain('fetch(\'http')
  })

  it('reconstructs person spans from WordPiece tokens and ignores non-person labels', () => {
    const collect = loadPersonSpanCollector()
    const entities = collect('Mahesh Uppala studies at college.', [
      { entity: 'B-PER', score: 0.96, word: 'ma' },
      { entity: 'B-PER', score: 0.95, word: '##hes' },
      { entity: 'B-PER', score: 0.94, word: '##h' },
      { entity: 'B-ORG', score: 0.95, word: 'up' },
      { entity: 'B-ORG', score: 0.95, word: '##pala' },
      { entity: 'O', score: 0.99, word: 'studies' },
    ])
    expect(entities).toEqual([{ text: 'Mahesh', score: 0.95 }])
  })

  it('groups adjacent B/I person tokens and rejects low-confidence predictions', () => {
    const collect = loadPersonSpanCollector()
    const entities = collect('John Doe and Casey', [
      { entity: 'B-PER', score: 0.91, word: 'John' },
      { entity: 'I-PER', score: 0.89, word: 'Doe' },
      { entity: 'B-PER', score: 0.65, word: 'Casey' },
    ])
    expect(entities).toEqual([{ text: 'John Doe', score: 0.9 }])
  })

  it('does not request Chrome’s unsupported microphone permission', () => {
    expect(manifest.permissions).not.toContain('microphone')
  })
})

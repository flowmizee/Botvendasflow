import makeWASocket, {
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  delay,
  DisconnectReason,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';

import qrcode from 'qrcode-terminal';
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import OpenAI from 'openai';
import { GROQ_API_KEY } from './config.js';

const buffers = {};
const filaEnvio = [];

// Transformados de 'const' para 'let' para permitir carregar o arquivo
let estadoConversas = {};
let historicoConversas = {}; // NOVO: Cérebro com a memória de cada chat
let midiasEnviadasPorContato = {};

let processandoFila = false;
let reconnectAttempts = 0;
let reconnecting = false;
let ultimoContatoProcessando = '';
const sequenciaMidiasPorContato = {};

const BASE_MIDIAS_DIR = '/storage/emulated/0/disparos';
const ARQUIVO_MEMORIA = './memoria.json'; // ARQUIVO DO CARTÃO DE MEMÓRIA

const client = new OpenAI({
  apiKey: GROQ_API_KEY,
  baseURL: 'https://api.groq.com/openai/v1',
});

// Modelos priorizados para o fluxo
const modelos = [
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b',
  'llama-3.3-70b-versatile'
];

const EXTENSOES_FOTO = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const EXTENSOES_VIDEO = new Set(['.mp4', '.mov', '.mkv', '.webm']);

// ==========================================
// FUNÇÕES DO CARTÃO DE MEMÓRIA (SALVAR/CARREGAR)
// ==========================================
function carregarMemoria() {
  if (fs.existsSync(ARQUIVO_MEMORIA)) {
    try {
      const dados = JSON.parse(fs.readFileSync(ARQUIVO_MEMORIA, 'utf-8'));
      const agora = Date.now();
      const limiteTempo = 24 * 60 * 60 * 1000; // 24 horas de validade

      if (dados.midiasEnviadasPorContato) {
        midiasEnviadasPorContato = dados.midiasEnviadasPorContato;
      }

      for (const numero in dados.estadoConversas) {
        const estado = dados.estadoConversas[numero];
        // Se a conversa teve atividade nas últimas 24h, ele lembra
        if (agora - (estado.lastUpdate || agora) < limiteTempo) {
          estadoConversas[numero] = estado;
          if (dados.historicoConversas && dados.historicoConversas[numero]) {
            historicoConversas[numero] = dados.historicoConversas[numero];
          }
        } else {
          // Limpa histórico de mídias muito antigos para não pesar
          for (const chave in midiasEnviadasPorContato) {
            if (chave.startsWith(numero + '::')) {
              delete midiasEnviadasPorContato[chave];
            }
          }
        }
      }
      console.log('💾 Cartão de memória (memoria.json) carregado com sucesso!');
    } catch (err) {
      console.log('⚠️ Erro ao carregar o cartão de memória:', err.message);
    }
  }
}

function salvarMemoria() {
  try {
    const dados = {
      estadoConversas,
      historicoConversas,
      midiasEnviadasPorContato
    };
    fs.writeFileSync(ARQUIVO_MEMORIA, JSON.stringify(dados, null, 2));
  } catch (err) {
    console.log('⚠️ Erro ao salvar no cartão de memória:', err.message);
  }
}
// ==========================================

function normalizarNumero(numero) {
  return String(numero || '').replace(/\D/g, '');
}

function normalizarComparacaoTexto(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

// Removida a remoção forçada de emojis para respeitar a regra do Prompt de "no máximo 1 emoji"
function normalizarSaida(texto) {
  return String(texto || '')
    .replace(/\s+/g, ' ')
    .replace(/[“”„‟«»]/g, '')
    .replace(/['"]/g, '')
    .trim();
}

function embaralharLista(lista) {
  const arr = [...lista];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function normalizarLinhaEstabelecimento(linha) {
  const limpa = String(linha || '').replace(/^\d+[.)-]?\s*/, '').trim();
  if (!limpa) return { nome: '', endereco: '' };
  const partes = limpa.split(',').map(p => p.trim()).filter(Boolean);
  return {
    nome: partes[0] || '',
    endereco: partes.slice(1).join(', ').trim() || '',
  };
}

function gerarVariantesTelefoneBR(numero) {
  const digits = normalizarNumero(numero);
  const variantes = new Set();
  if (!digits) return [];
  const add = v => { if (v) variantes.add(v); };
  add(digits);
  const sem55 = digits.startsWith('55') && digits.length > 2 ? digits.slice(2) : digits;
  add(sem55);
  if (sem55.length === 11 && sem55[2] === '9') add(sem55.slice(0, 2) + sem55.slice(3));
  if (sem55.length === 10) add(sem55.slice(0, 2) + '9' + sem55.slice(2));
  if (digits.startsWith('55')) {
    const local = digits.slice(2);
    add(local);
    if (local.length === 11 && local[2] === '9') add(local.slice(0, 2) + local.slice(3));
    if (local.length === 10) add(local.slice(0, 2) + '9' + local.slice(2));
  }
  return [...variantes];
}

function numeroCombina(a, b) {
  const ca = gerarVariantesTelefoneBR(a);
  const cb = gerarVariantesTelefoneBR(b);
  return ca.some(x => cb.includes(x));
}

function obterNumeroRemetente(msg, jid) {
  const candidatos = [
    msg?.key?.participantPn,
    msg?.key?.senderPn,
    msg?.key?.participantLid,
    msg?.key?.senderLid,
    jid?.split('@')[0],
  ];
  for (const candidato of candidatos) {
    const n = normalizarNumero(candidato);
    if (n) return n;
  }
  return '';
}

function obterEstadoConversa(numero) {
  const n = normalizarNumero(numero);
  if (!estadoConversas[n]) {
    estadoConversas[n] = {
      encerrada: false,
      midiasEnviadas: false,
      lastUpdate: Date.now()
    };
    salvarMemoria(); // Salva sempre que alguém novo entrar no funil
  } else {
    estadoConversas[n].lastUpdate = Date.now();
  }
  return estadoConversas[n];
}

function limparTimersBuffers() {
  for (const key of Object.keys(buffers)) {
    if (buffers[key]?.timer) clearTimeout(buffers[key].timer);
    delete buffers[key];
  }
}

function limparSequenciasMidias() {
  for (const key of Object.keys(sequenciaMidiasPorContato)) delete sequenciaMidiasPorContato[key];
}

function classificarMidiaPorExtensao(caminhoArquivo) {
  const ext = path.extname(String(caminhoArquivo || '')).toLowerCase();
  if (EXTENSOES_FOTO.has(ext)) return 'foto';
  if (EXTENSOES_VIDEO.has(ext)) return 'video';
  return 'ignorar';
}

function resolverCaminhoMidiaProduto(arquivo) {
  const limpo = String(arquivo || '').trim().replace(/^["']|["']$/g, '');
  if (!limpo) return '';
  if (path.isAbsolute(limpo)) return limpo;
  if (limpo.startsWith('/storage/emulated/0/disparos/')) return limpo;
  return path.resolve(BASE_MIDIAS_DIR, limpo);
}

function carregarNichos() {
  const nichos = [];
  for (let i = 1; i <= 10; i++) {
    const numerosFile = `numeros${i}.txt`;
    const promptFile = `prompt${i}.txt`;
    const mensagensFile = `mensagens${i}.txt`;
    const produtosFile = `produtos${i}.txt`;
    const controlFile = `control${i}.txt`;

    if (!fs.existsSync(numerosFile)) continue;

    const numeros = fs.readFileSync(numerosFile, 'utf-8')
      .split('\n')
      .map(n => normalizarNumero(n))
      .filter(Boolean);

    const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf-8').trim() : '';

    const estabelecimentos = fs.existsSync(mensagensFile)
      ? fs.readFileSync(mensagensFile, 'utf-8')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .map(normalizarLinhaEstabelecimento)
        .filter(e => e.nome || e.endereco)
      : [];

    let qtdMidiasControlada = 1;
    if (fs.existsSync(controlFile)) {
      const parsed = parseInt(fs.readFileSync(controlFile, 'utf-8').trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) qtdMidiasControlada = parsed;
    }

    const produtos = [];
    if (fs.existsSync(produtosFile)) {
      const vistos = new Set();
      const itens = fs.readFileSync(produtosFile, 'utf-8').split('\n').map(l => l.trim()).filter(Boolean);
      for (const item of itens) {
        const caminho = resolverCaminhoMidiaProduto(item);
        if (!caminho || vistos.has(caminho) || !fs.existsSync(caminho)) continue;
        if (classificarMidiaPorExtensao(caminho) === 'ignorar') continue;
        vistos.add(caminho);
        produtos.push(caminho);
      }
    }

    nichos.push({ id: i, numeros, prompt, estabelecimentos, produtos, qtdMidiasControlada });
  }
  return nichos;
}

function obterNichoPorNumero(numero, nichos) {
  return nichos.find(nicho => nicho.numeros.some(n => numeroCombina(n, numero))) || null;
}

function obterPrompt(numero, nichos) {
  const nicho = obterNichoPorNumero(numero, nichos);
  return nicho?.prompt || 'Você é um assistente natural, educado e objetivo.';
}

function obterDadosEstabelecimento(numero, nichos) {
  const nicho = obterNichoPorNumero(numero, nichos);
  if (!nicho) return { nome: 'seu estabelecimento', endereco: 'aí na região' };
  const idx = nicho.numeros.findIndex(n => numeroCombina(n, numero));
  const dados = nicho.estabelecimentos[idx] || nicho.estabelecimentos[0] || null;
  return {
    nome: dados?.nome || 'seu estabelecimento',
    endereco: dados?.endereco || 'aí na região',
  };
}

function obterMimePorExtensao(caminhoArquivo) {
  const ext = path.extname(String(caminhoArquivo || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.mkv') return 'video/x-matroska';
  return '';
}

function ordenarDuplaMidia(lista) {
  if (!Array.isArray(lista) || lista.length <= 1) return lista || [];
  if (lista.length === 2) {
    const t1 = classificarMidiaPorExtensao(lista[0]);
    const t2 = classificarMidiaPorExtensao(lista[1]);
    if (t1 === 'video' && t2 === 'foto') return [lista[1], lista[0]];
  }
  return lista;
}

function obterQtdMidiasControlada(nicho) {
  const v = Number.parseInt(String(nicho?.qtdMidiasControlada ?? 1), 10);
  return Number.isFinite(v) && v > 0 ? v : 1;
}

function obterProximaSequenciaProdutos(nicho, numero) {
  const chaveContato = `${numero}::${nicho.id}`;
  if (midiasEnviadasPorContato[chaveContato]) return null;
  const lista = Array.isArray(nicho.produtos) ? nicho.produtos : [];
  if (!lista.length) return null;
  
  const qtdDefinida = obterQtdMidiasControlada(nicho);
  let estado = sequenciaMidiasPorContato[chaveContato];
  if (!estado || !Array.isArray(estado.deck) || estado.deck.length === 0) {
    estado = { deck: embaralharLista(lista), cursor: 0 };
  }
  if (estado.cursor >= estado.deck.length) estado = { deck: embaralharLista(lista), cursor: 0 };
  
  const restantesNaRodada = estado.deck.length - estado.cursor;
  const quantidadeAgora = Math.min(qtdDefinida, restantesNaRodada);
  const itens = estado.deck.slice(estado.cursor, estado.cursor + quantidadeAgora);
  estado.cursor += quantidadeAgora;
  
  if (estado.cursor >= estado.deck.length) estado = { deck: embaralharLista(lista), cursor: 0 };
  sequenciaMidiasPorContato[chaveContato] = estado;
  
  return { itens: ordenarDuplaMidia(itens), chaveContato };
}

async function enviarSequenciaProdutos(sock, jid, numero, nicho, legenda) {
  const sequencia = obterProximaSequenciaProdutos(nicho, numero);
  if (!sequencia) return false;
  const { itens, chaveContato } = sequencia;
  
  try {
    if (!itens.length) return false;
    const enviarLegendaSeparada = itens.length > 1;
    
    if (itens.length > 1) {
      console.log(`🖼️ Enviando ${itens.length} mídias de exemplo...`);
      await manterDigitando(sock, jid, tempoDigitandoAleatorio());
    }
    
    for (let i = 0; i < itens.length; i++) {
      const caminho = itens[i];
      const buffer = fs.readFileSync(caminho);
      const mime = obterMimePorExtensao(caminho);
      const tipo = classificarMidiaPorExtensao(caminho);
      const msg = {};
      
      if (tipo === 'foto') msg.image = buffer;
      else if (tipo === 'video') msg.video = buffer;
      else continue;
      
      if (mime) msg.mimetype = mime;
      if (!enviarLegendaSeparada && legenda) msg.caption = legenda;
      
      await sock.sendMessage(jid, msg);
      if (i < itens.length - 1) await delay(1200);
    }
    
    if (enviarLegendaSeparada && legenda) {
      await delay(1200);
      await sock.sendMessage(jid, { text: legenda });
    }
    
    midiasEnviadasPorContato[chaveContato] = true;
    salvarMemoria(); // Salva no arquivo que a mídia foi enviada
    // NÃO ENCERRAMOS MAIS A CONVERSA AQUI. A venda continua!
    return true;
  } catch (err) {
    console.log('❌ Erro ao enviar produtos:', err.message);
    return false;
  }
}

function tempoEsperaAleatorio() {
  const tempos = [30000, 35000, 40000, 50000, 33000]; 
  return tempos[Math.floor(Math.random() * tempos.length)];
}

function tempoDigitandoAleatorio() {
  const tempos = [8000, 10000, 12000, 15000, 7000]; 
  return tempos[Math.floor(Math.random() * tempos.length)];
}

function tempoDebounce() {
  return 4000; // Tempo aguardando o cliente terminar de mandar várias mensagens
}

function tempoEntreContatosAleatorio() {
  return 2000;
}

async function dormirComChecagem(ms, checar) {
  let restante = Math.max(0, ms);
  while (restante > 0) {
    const passo = Math.min(1000, restante);
    await delay(passo);
    restante -= passo;
    if (typeof checar === 'function' && checar()) return true;
  }
  return false;
}

async function manterDigitando(sock, jid, duracaoMs) {
  try { await sock.presenceSubscribe(jid); } catch {}
  try { await sock.sendPresenceUpdate('composing', jid); } catch {}
  const passo = 3000;
  let restante = Math.max(0, duracaoMs);
  while (restante > 0) {
    const espera = Math.min(passo, restante);
    await delay(espera);
    restante -= espera;
    if (restante > 0) {
      try { await sock.sendPresenceUpdate('composing', jid); } catch {}
    }
  }
  try { await sock.sendPresenceUpdate('paused', jid); } catch {}
}

function chaveContatoFila(job) {
  return `${normalizarNumero(job?.numero)}::${String(job?.jid || '')}`;
}

function enfileirarResposta(job) {
  const chave = chaveContatoFila(job);
  const jaTemMesmoContatoNaFila = filaEnvio.some(item => chaveContatoFila(item) === chave);
  const mesmoContatoAtivo = processandoFila && ultimoContatoProcessando === chave;
  if (jaTemMesmoContatoNaFila || mesmoContatoAtivo) job.semEsperaInicial = true;
  filaEnvio.push(job);
  processarFila();
}

async function processarFila() {
  if (processandoFila) return;
  processandoFila = true;
  try {
    while (filaEnvio.length > 0) {
      const job = filaEnvio.shift();
      if (!job) continue;
      const { sock, jid, resposta } = job;
      const chaveContato = chaveContatoFila(job);
      ultimoContatoProcessando = chaveContato;
      try {
        if (!job.semEsperaInicial) await delay(tempoEsperaAleatorio());
        
        await manterDigitando(sock, jid, tempoDigitandoAleatorio());
        await sock.sendMessage(jid, { text: resposta });
        console.log(`✅ Mensagem enviada para ${jid}`);
        
        if (filaEnvio.length > 0) await delay(tempoEntreContatosAleatorio());
      } catch (err) {
        console.log(`❌ Erro envio para ${jid}: ${err.message}`);
      } finally {
        if (filaEnvio.length === 0) ultimoContatoProcessando = '';
      }
    }
  } finally {
    processandoFila = false;
    if (filaEnvio.length === 0) ultimoContatoProcessando = '';
  }
}

// Verifica se o cliente quer ver os exemplos de forma natural
function pediuParaVerExemplo(texto) {
  const t = normalizarComparacaoTexto(texto);
  return /(quero ver|pode mostrar|manda|pode mandar|mostra|fechou|vamos|bora|pode ser|pode sim|manda a[ií]|ok|beleza|certo|perfeito|claro|pode enviar|sim\b|gostaria|tenho interesse)/i.test(t) && !/(n[aã]o|num|nada|errado)/i.test(t);
}

// Verifica se o cliente quer encerrar/fechar negócio ou se foi contato errado
function verificarEncerramento(texto) {
  const t = normalizarComparacaoTexto(texto);
  if (/(quero fechar|manda as fotos|pode mandar as fotos|j[aá] pode fazer|vamos fechar|fechar agora|me manda as fotos|pode come[çc]ar|passa o pix|passa a chave)/i.test(t)) {
    return 'fechou_negocio';
  }
  if (/(n[aã]o sou eu|n[uú]mero errado|n[aã]o [eé] daqui|engano|contato errado|desculpe engano)/i.test(t)) {
    return 'numero_errado';
  }
  return null;
}

async function transcreverAudio(buffer, numero) {
  console.log('🎤 Áudio recebido, transcrevendo...');
  if (!buffer || buffer.length < 500) return '[áudio vazio]';
  const id = Date.now();
  const base = `audio_${numero}_${id}`;
  const input = `${base}.ogg`;
  const wav = `${base}.wav`;
  const txt = `${base}.txt`;
  fs.writeFileSync(input, buffer);
  return new Promise((resolve) => {
    exec(`ffmpeg -y -i "${input}" -ar 16000 -ac 1 -c:a pcm_s16le "${wav}"`, (err) => {
      if (err) {
        try { fs.unlinkSync(input); } catch {}
        return resolve('[erro áudio]');
      }
      exec(`./whisper.cpp/build/bin/whisper-cli -m ./whisper.cpp/models/ggml-base.bin -f "${wav}" -l pt -otxt -of "${base}"`, (err, stdout) => {
        try { fs.unlinkSync(input); fs.unlinkSync(wav); } catch {}
        let bruto = '';
        try {
          if (fs.existsSync(txt)) {
            bruto = fs.readFileSync(txt, 'utf-8');
            fs.unlinkSync(txt);
          } else {
            bruto = String(stdout || '');
          }
        } catch { bruto = String(stdout || ''); }
        const texto = String(bruto || '').split(/\r?\n/).map(l => String(l || '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        resolve(texto || '[áudio vazio]');
      });
    });
  });
}

// ==========================================
// O NOVO CÉREBRO DA INTELIGÊNCIA ARTIFICIAL
// ==========================================
async function gerarRespostaIA(numero, promptBase, dados, loteTexto) {
  const { nome, endereco } = dados;

  // Criação do histórico se não existir
  if (!historicoConversas[numero]) {
    historicoConversas[numero] = [];
  }

  // Registra a mensagem do usuário no histórico
  historicoConversas[numero].push({ role: 'user', content: loteTexto });
  
  // Limita a memória para as últimas 12 mensagens (economiza tokens e foca no presente)
  if (historicoConversas[numero].length > 12) {
    historicoConversas[numero] = historicoConversas[numero].slice(-12);
  }
  salvarMemoria(); // Salva mensagem do usuário

  // Instrução firme garantindo que o robô seja humano e siga apenas o prompt
  const systemContent = `Você é um assistente de vendas altamente humano operando via WhatsApp.
Seu objetivo é conduzir a conversa de forma natural, fluida e direta.

A SUA BÍBLIA É O SEGUINTE PROMPT DO NICHO:
${promptBase}

DADOS DO CLIENTE ATUAL:
Nome: ${nome}
Endereço: ${endereco}

DIRETRIZES FUNDAMENTAIS DE COMPORTAMENTO:
1. LEIA O HISTÓRICO DA CONVERSA: Você tem acesso ao que acabou de ser falado. NUNCA repita a mensagem de abertura se a conversa já começou.
2. Se o cliente perguntar "É sobre o quê?" ou "Como assim?", responda de forma simples explicando a ideia (conforme seu treinamento), de forma humana e sem enviar blocos de texto gigantes.
3. Se o cliente aceitar ver o exemplo ("Sim", "Manda", "Pode ser"), aplique Imediatamente a lógica "FLUXO APÓS RESPOSTA POSITIVA" que está no seu prompt base.
4. NUNCA use aspas nas suas falas (ex: "texto").
5. NUNCA use títulos em markdown (ex: **Título**).
6. NUNCA use saudações como: "oi", "olá", "bom dia", "boa tarde", "boa noite".
7. Personalize usando Nome e Endereço do cliente apenas quando for natural (normalmente apenas no início).
8. Siga à risca as REGRAS DE CONTEXTO E RESPOSTAS do seu prompt caso ele faça perguntas como (quem é, onde mora, se é golpe).
9. Mantenha as frases curtas, leves e persuasivas. Como alguém digitando no celular de verdade.`;

  const mensagensParaGroq = [
    { role: 'system', content: systemContent },
    ...historicoConversas[numero]
  ];

  for (const modelo of modelos) {
    try {
      const response = await client.chat.completions.create({
        model: modelo,
        messages: mensagensParaGroq,
        temperature: 0.45,
        max_tokens: 300,
      });

      let resposta = response.choices[0].message.content.trim();
      resposta = normalizarSaida(resposta); // Remove aspas extras, mas mantém emojis permitidos

      // Registra a resposta da IA no histórico
      historicoConversas[numero].push({ role: 'assistant', content: resposta });
      salvarMemoria(); // Salva a resposta do robô

      return resposta;
    } catch (err) {
      console.log(`⚠️ Erro no modelo ${modelo}: ${err.message}`);
      if (err?.status === 429) continue; // Rate limit, tenta o próximo modelo
    }
  }

  return ""; // Caso raro de falha total em todos os modelos
}

async function processarLoteContato(sock, jid, numero, nichos) {
  const buffer = buffers[numero];
  if (!buffer || buffer.processing) return;
  buffer.processing = true;

  try {
    let loteMensagens = [];

    while (true) {
      if (buffer.mensagens.length) {
        loteMensagens.push(...buffer.mensagens.splice(0, buffer.mensagens.length));
      }
      if (!loteMensagens.length) break;

      const seqInicio = buffer.seq;
      const loteTexto = loteMensagens.join('\n').trim();
      const promptBase = obterPrompt(numero, nichos);
      const dadosEstabelecimento = obterDadosEstabelecimento(numero, nichos);
      const estado = obterEstadoConversa(numero);

      const espera = tempoEsperaAleatorio();
      await dormirComChecagem(espera, () => buffer.seq !== seqInicio || buffer.mensagens.length > 0);
      if (buffer.seq !== seqInicio || buffer.mensagens.length > 0) continue;

      console.log(`\n===========================================`);
      console.log(`🗣️ LENDO CLIENTE [${numero}]: ${loteTexto}`);
      console.log(`===========================================`);

      // 1. CHECAGEM DE ENVIO DE MÍDIA (Dinâmico conforme a aceitação)
      if (!estado.midiasEnviadas && pediuParaVerExemplo(loteTexto)) {
        console.log(`🎬 Cliente quer ver exemplo! Disparando mídias...`);
        const nichoAtual = obterNichoPorNumero(numero, nichos);
        if (nichoAtual) {
          const enviadoOk = await enviarSequenciaProdutos(sock, jid, numero, nichoAtual, "");
          if (enviadoOk) {
            estado.midiasEnviadas = true;
            salvarMemoria(); // Atualiza memória que mídia foi enviada
          }
        }
      }

      // 2. IA GERA A RESPOSTA (com contexto)
      const resposta = await gerarRespostaIA(numero, promptBase, dadosEstabelecimento, loteTexto);

      if (buffer.seq !== seqInicio || buffer.mensagens.length > 0) continue;

      // 3. ENVIA TEXTO
      if (resposta) {
        enfileirarResposta({ sock, jid, resposta, numero });
      }

      // 4. VERIFICA ENCERRAMENTO (Número errado ou venda fechada)
      const checagemEncerramento = verificarEncerramento(loteTexto);
      if (checagemEncerramento === 'numero_errado' || checagemEncerramento === 'fechou_negocio') {
        estado.encerrada = true;
        salvarMemoria(); // Grava encerramento
        console.log(`🛑 Conversa com ${numero} encaminhada para encerramento automático.`);
      }

      break;
    }
  } finally {
    buffer.processing = false;
    if (buffer.mensagens.length) {
      if (buffer.timer) clearTimeout(buffer.timer);
      buffer.timer = setTimeout(() => {
        processarLoteContato(sock, jid, numero, nichos).catch(err => console.log('❌ Erro:', err.message));
      }, 500);
    }
  }
}

async function startWhatsApp() {
  const authDir = './auth_info';
  const existeSessao = fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0;
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    browser: ['Flowmize', 'Chrome', '1.0'],
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !existeSessao) {
      console.clear();
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log('✅ WhatsApp conectado');
      reconnectAttempts = 0;
      reconnecting = false;
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log('⚠️ Conexão fechada:', statusCode);
      if (!reconnecting) {
        reconnecting = true;
        limparTimersBuffers();
        limparSequenciasMidias();
        // AVISO: Removi limparEstadosConversa() daqui para a memória não resetar quando a internet oscilar
        if (statusCode === DisconnectReason.loggedOut) {
          try { fs.rmSync(authDir, { recursive: true, force: true }); } catch {}
          console.log('❌ Sessão expirada. Reconectando...');
          setTimeout(() => startBot(), 3000);
          return;
        }
        reconnectAttempts++;
        const wait = Math.min(30000 * reconnectAttempts, 300000);
        console.log(`🔄 Reconectando automaticamente em ${wait / 1000}s...`);
        setTimeout(() => startBot(), wait);
      }
    }
  });

  return sock;
}

async function startBot() {
  carregarMemoria(); // Carrega todo o cérebro logo ao iniciar!

  const sock = await startWhatsApp();
  const nichos = carregarNichos();

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg?.message || msg.key.fromMe) return;

    const jid = msg.key.remoteJid;
    const numero = obterNumeroRemetente(msg, jid);

    if (jid?.endsWith('@g.us')) return;

    const nichoAtual = obterNichoPorNumero(numero, nichos);
    if (!nichoAtual) return;

    const estado = obterEstadoConversa(numero);
    if (estado.encerrada) return;

    let texto = msg.message.conversation || msg.message.extendedTextMessage?.text || '';

    if (msg.message.audioMessage || msg.message.pttMessage) {
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
          logger: console,
          reuploadRequest: sock.updateMediaMessage,
        });
        const transcricao = await transcreverAudio(buffer, numero);
        texto += `\n[ÁUDIO]: ${transcricao}`;
      } catch (err) { texto += '\n[ÁUDIO]: [erro]'; }
    }

    if (!buffers[numero]) {
      buffers[numero] = { mensagens: [], timer: null, seq: 0, processing: false };
    }

    buffers[numero].mensagens.push(texto);
    buffers[numero].seq += 1;

    if (buffers[numero].timer) clearTimeout(buffers[numero].timer);

    buffers[numero].timer = setTimeout(() => {
      processarLoteContato(sock, jid, numero, nichos).catch(err => console.log('❌ Erro no processamento:', err.message));
    }, tempoDebounce());
  });

  console.log('🤖 BOT COM MEMÓRIA ATIVO');
}

startBot();

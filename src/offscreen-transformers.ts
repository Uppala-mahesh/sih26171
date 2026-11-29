// Browser-only entry for the MV3 offscreen document. The bundle is generated
// into public/ so extension pages load a self-contained ES module with no bare
// npm specifiers that Chrome cannot resolve.
export {
  env,
  AutoTokenizer,
  BertTokenizer,
  BertForTokenClassification,
  AutoProcessor,
  CLIPTextModelWithProjection,
  CLIPVisionModelWithProjection,
  RawImage,
} from '@huggingface/transformers'

// Keep the data outside both bundles. The selected language determines
// the immutable URL. No user vocabulary or query participates in it.
import {modelAsset} from './model-urls.js';
const frequencies=new Map([
  ['de',640,'a4e26434cf8060ceada82a6b117c2bb907ebfb63d39230c3c289fe77ff07bb58'],
  ['en',320,'4753145c559eb4aa2ba746d68bf2dd4d1319df4409597a69e76d6f46657e9fd4'],
  ['fr',320,'948a953acf8087ab7480796807780bb55a5625508ab6f22ff7c5e6f6445369d7'],
  ['ru',960,'988ca014ae0a66eefbc6252bb5b42acd01f7b143956d9e58ae5f35e78c53fef8'],
  ['uk',640,'f8ae3b833087e83fb2d35826b2f3708f43fc78ead849183e63418d81eb4f0ef7']
].map(([code,kib,sha256])=>[code,Object.freeze({
  name:'rank-'+code,size:kib*1024+512,sha256,
  url:modelAsset(code+'.bin')
})]));

export const rankModelFor=code=>frequencies.get(code.toLowerCase());

import type {
  EnglishPhonicsDensity,
  EnglishPhonicsRun,
  EnglishWordPhonics,
  PhonicsChunk,
  PhonicsChunkKind,
  PhonicsQuizTarget,
  PhonicsRuleInsight,
  PhonicsRuleTag,
  PhonicsSyllable,
} from './englishPhonicsTypes';

export type {
  EnglishPhonicsDensity,
  EnglishPhonicsRun,
  EnglishWordPhonics,
  PhonicsBreakdownCardProps,
  PhonicsChunk,
  PhonicsChunkKind,
  PhonicsQuizTarget,
  PhonicsRuleInsight,
  PhonicsRuleTag,
  PhonicsSyllable,
} from './englishPhonicsTypes';

// ---------------------------------------------------------------------------
// Rule Tag Metadata
// ---------------------------------------------------------------------------

export const PHONICS_RULE_TAG_META: Readonly<
  Record<PhonicsRuleTag, { label: string; shortLabel: string }>
> = {
  silent_letter: { label: '含静音字母', shortLabel: '静音字母' },
  special_digraph: { label: '特殊字母组合', shortLabel: '特殊组合' },
  common_affix: { label: '高频发声后缀', shortLabel: '高频后缀' },
  r_controlled: { label: 'R 控元音', shortLabel: 'R 控元音' },
  vowel_team: { label: '元音组合', shortLabel: '元音组合' },
  magic_e: { label: '开音节长元音', shortLabel: 'Magic E' },
  schwa_reduction: { label: '弱读音节', shortLabel: '弱读 /ə/' },
  irregular_sight: { label: '易错拼写', shortLabel: '易错拼写' },
  multisyllable: { label: '多音节长词', shortLabel: '多音节' },
};

export function getPhonicsRuleTagLabel(tag: PhonicsRuleTag): string {
  return PHONICS_RULE_TAG_META[tag].label;
}

// ---------------------------------------------------------------------------
// Lazy Dictionary Loader & Compact Front-Coded Decoder
// ---------------------------------------------------------------------------

let dictMap: Map<string, string> | null = null;
let codeToPhone: Map<string, string> | null = null;
let loadPromise: Promise<boolean> | null = null;
const readyListeners = new Set<() => void>();

const WORD_CACHE_LIMIT = 4000;
const RUNS_CACHE_LIMIT = 2000;
const wordCache = new Map<string, EnglishWordPhonics>();
const runsCache = new Map<string, EnglishPhonicsRun[]>();

function decodePhonicsDict(
  encoded: string,
  alphabet: readonly string[],
  codes: string,
): { map: Map<string, string>; decoder: Map<string, string> } {
  const decoder = new Map<string, string>();
  for (let i = 0; i < alphabet.length; i += 1) {
    decoder.set(codes[i], alphabet[i]);
  }
  const map = new Map<string, string>();
  let prevWord = '';
  let prevPhoneStr = '';
  let pos = 0;
  const len = encoded.length;

  while (pos < len) {
    let nl = encoded.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let end = nl;
    if (end > pos && encoded.charCodeAt(end - 1) === 13) end -= 1;

    if (end > pos) {
      const kwCode = encoded.charCodeAt(pos);
      const kw = kwCode >= 97 ? kwCode - 87 : kwCode - 48;
      let j = pos + 1;
      while (j < end) {
        const c = encoded.charCodeAt(j);
        if ((c >= 97 && c <= 122) || c === 39) j += 1;
        else break;
      }
      const word = prevWord.slice(0, kw) + encoded.slice(pos + 1, j);
      const kpCode = encoded.charCodeAt(j);
      const kp = kpCode >= 65 ? kpCode - 55 : kpCode - 48;
      const phoneStr = prevPhoneStr.slice(0, kp) + encoded.slice(j + 1, end);
      map.set(word, phoneStr);
      prevWord = word;
      prevPhoneStr = phoneStr;
    }
    pos = nl + 1;
  }

  return { map, decoder };
}

/**
 * Preferred US citation pronunciations for high-frequency heteronyms whose
 * first entry in CMUdict is the less common form (e.g. past-tense `read` /rɛd/
 * or noun `lead` /lɛd/), ensuring phonics breakdown matches standalone TTS audio.
 */
const PREFERRED_PRONUNCIATION_OVERRIDES: Readonly<Record<string, readonly string[]>> = {
  read: ['R', 'IY1', 'D'],
  live: ['L', 'IH1', 'V'],
  lead: ['L', 'IY1', 'D'],
  wind: ['W', 'IH1', 'N', 'D'],
  wound: ['W', 'UW1', 'N', 'D'],
  use: ['Y', 'UW1', 'Z'],
  invalid: ['IH0', 'N', 'V', 'AE1', 'L', 'AH0', 'D'],
  decide: ['D', 'IH0', 'S', 'AY1', 'D'],
};

function lookupDictPhones(normalized: string): string[] | null {
  if (!dictMap || !codeToPhone) return null;
  if (normalized === 'a') return ['AH0'];
  if (normalized === 'i') return ['AY1'];
  const preferred = PREFERRED_PRONUNCIATION_OVERRIDES[normalized];
  if (preferred) return [...preferred];
  const encoded = dictMap.get(normalized);
  if (!encoded) return null;
  const out = new Array<string>(encoded.length);
  for (let i = 0; i < encoded.length; i += 1) {
    const p = codeToPhone.get(encoded[i]);
    if (!p) return null;
    out[i] = p;
  }
  return out;
}

export function isEnglishPhonicsReady(): boolean {
  return dictMap !== null && codeToPhone !== null;
}

export function subscribeEnglishPhonicsReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

export async function ensureEnglishPhonicsLoaded(): Promise<boolean> {
  if (isEnglishPhonicsReady()) return true;
  if (!loadPromise) {
    loadPromise = import('./englishPhonicsDictData')
      .then((mod) => {
        const { map, decoder } = decodePhonicsDict(
          mod.PHONICS_DICT_ENCODED,
          mod.PHONICS_DICT_ALPHABET,
          mod.PHONICS_DICT_CODES,
        );
        dictMap = map;
        codeToPhone = decoder;
        for (const listener of readyListeners) {
          try {
            listener();
          } catch {}
        }
        return true;
      })
      .catch(() => {
        loadPromise = null;
        return false;
      });
  }
  return loadPromise;
}

// ---------------------------------------------------------------------------
// Text Detection & Word Extraction
// ---------------------------------------------------------------------------

const HAS_ENGLISH_WORD_RE = /[A-Za-z]{2,}/;
const WORD_TOKEN_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
const SINGLE_ENGLISH_WORD_RE = /^[A-Za-z]+(?:['-][A-Za-z]+)*$/;
const OUTER_TRIM_RE = /^[\s"'“”‘’`«»‹›()[\]{}<>.,;:!?…—–~*_/\\|]+|[\s"'“”‘’`«»‹›()[\]{}<>.,;:!?…—–~*_/\\|]+$/g;

export function hasEnglishWords(text: string): boolean {
  return Boolean(text) && HAS_ENGLISH_WORD_RE.test(text);
}

export function extractSingleEnglishWord(text: string): string | null {
  if (!text) return null;
  const trimmed = text
    .trim()
    .replaceAll('\u2019', "'")
    .replaceAll('\u2018', "'")
    .replace(OUTER_TRIM_RE, '')
    .trim();
  if (!trimmed || trimmed.length > 48) return null;
  if (!SINGLE_ENGLISH_WORD_RE.test(trimmed)) return null;
  // Reject pure apostrophe/hyphen edge cases and require at least one ASCII letter.
  if (!/[A-Za-z]/.test(trimmed)) return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Common Everyday Vocabulary & Ultra-Basic Sight Words (for `rare` mode)
// ---------------------------------------------------------------------------

/**
 * Top ~500 ultra-common everyday English words (including basic sight words with
 * silent letters or irregular spellings like know/write/night/could/through/thought)
 * kept clean in `rare` inline ruby mode so adult book pages stay calm and readable.
 */
const TOP_BASIC_SIGHT_WORDS = new Set(
  (
    'the be to of and a in that have it for not on with he as you do at this but his by from ' +
    'they we say her she or an will my one all would there their what so up out if about who ' +
    'get which go me when make can like time no just him know take people into year your good ' +
    'some could them see other than then now look only come its over think also back after use ' +
    'two how our work first well way even new want because any these give day most us are was ' +
    'were been has had did does done said says made went came took saw knew got gave found ' +
    'told thought felt left brought bought caught taught fought kept slept built sent spent ' +
    'heard held stood understood began became grew drew flew threw knew shown worn torn born ' +
    'should might must shall may will can could would ought need dare ' +
    'very much more many such own same another both each every few little long great old right ' +
    'big high different small large next early young important public bad real best better ' +
    'true sure free full hard whole real sure clear open close late fast slow short low wide ' +
    'deep dark light bright warm cold hot cool dry wet clean nice kind fine easy simple strong ' +
    'weak rich poor heavy empty ready happy sorry angry afraid glad proud quiet loud sweet ' +
    'here where why while still again never always often ever already yet soon almost enough ' +
    'quite rather too away around along across through though although however therefore ' +
    'whether either neither without within between among under above below behind beside ' +
    'near against during before since until toward towards upon onto into off down ' +
    'man men woman women child children boy girl person family father mother parent son ' +
    'daughter brother sister friend husband wife baby king queen doctor teacher student ' +
    'world life hand part place case week company system program question number night point ' +
    'home water room area money story fact month lot study book eye job word business issue ' +
    'side head house service power hour game line end member law car city name team minute ' +
    'idea kid body back face others level office door health art war history party result ' +
    'change morning reason research moment air force education foot feet boy girl food fire ' +
    'land wind rain snow sun moon star sky sea river tree flower bird dog cat horse fish ' +
    'house school church street road bridge town village country state nation earth heart ' +
    'mind voice sound music song color picture letter paper page table chair bed window wall ' +
    'floor roof garden kitchen light dark night morning afternoon evening today tomorrow ' +
    'yesterday summer winter spring autumn fall year month week hour minute second ' +
    'write wrote written read speak spoke spoken talk walk listen watch look hear feel touch ' +
    'hold carry bring buy sell pay cost give send show tell ask answer call play run jump ' +
    'sit stand lie sleep wake eat drink cook live die love hate like want hope wish try help ' +
    'start begin stop finish keep let leave move turn open close put set pull push cut break ' +
    'build create grow learn teach study remember forget believe mean seem appear happen ' +
    'change follow lead meet wait stay live work rest travel visit return reach pass win lose ' +
    'fight kill save hurt laugh smile cry shout whisper sing dance draw paint clean wash wear ' +
    'half whole eight weight height straight bright fight sight flight tight slight fright ' +
    'sign design listen castle island answer sword honest hour ghost knee knife knock wrap ' +
    'wrong wrist lamb thumb climb comb bomb calm palm talk walk folk yolk chalk ' +
    'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
    'sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety ' +
    'hundred thousand million billion first second third fourth fifth sixth seventh eighth ' +
    'ninth tenth once twice ' +
    'monday tuesday wednesday thursday friday saturday sunday ' +
    'january february march april may june july august september october november december ' +
    'something anything nothing everything someone anyone noone everyone somebody anybody ' +
    'nobody everybody somewhere anywhere nowhere everywhere myself yourself himself herself ' +
    'itself ourselves themselves whatever whoever whenever wherever however'
  ).split(' '),
);

/**
 * ~2,200 everyday common English words (CEFR A1-B1 core) considered basic
 * for adult readers. Regular inflections of these words are also treated as common.
 */
const COMMON_ENGLISH_BASE_WORDS = new Set([
  ...TOP_BASIC_SIGHT_WORDS,
  ...(
    'able aboard abroad absence absent accept access accident account achieve acid across act ' +
    'action active activity actor actress actual add addition address admire admit adopt adult ' +
    'advance advantage adventure advice advise affair affect afford afraid africa african after ' +
    'afternoon again against age agency agent agree agreement ahead aid aim air aircraft ' +
    'airline airport alarm album alcohol alive all allow almost alone along aloud already also ' +
    'although always amaze amazing ambition america american among amount amuse ancient and ' +
    'angel anger angle angry animal ankle announce annoy annual another answer ant anxious ' +
    'any anybody anyone anything anyway anywhere apart apartment apologize apology appeal ' +
    'appear appearance apple application apply appoint appointment appreciate approach approve ' +
    'april area argue argument arise arm army around arrange arrangement arrest arrival arrive ' +
    'arrow art article artist ashamed aside ask asleep aspect assist assistance assistant ' +
    'associate assume assure athlete atmosphere atom attach attack attempt attend attention ' +
    'attitude attract attraction attractive audience august aunt author authority auto autumn ' +
    'available avenue average avoid awake award aware away awful awkward baby back background ' +
    'backward bacon bad badge bag baggage bake baker balance balcony ball balloon banana band ' +
    'bank banker bar barber bare bargain bark barn barrel base baseball basic basin basis ' +
    'basket basketball bat bath bathe bathroom battery battle bay beach beam bean bear beard ' +
    'beast beat beautiful beauty because become bed bedroom bee beef beer before beg begin ' +
    'beginning behave behavior behind being belief believe bell belong below belt bench bend ' +
    'beneath benefit berry beside best bet better between beyond bicycle bid big bike bill ' +
    'billion bind bird birth birthday biscuit bit bite bitter black blade blame blank blanket ' +
    'blast bleed blend bless blind block blond blood bloom blow blue board boast boat body boil ' +
    'bold bomb bond bone bonus book boom boot border bore boring born borrow boss both bother ' +
    'bottle bottom bounce bound bow bowl box boy brain brake branch brand brass brave bread ' +
    'break breakfast breast breath breathe breed breeze brick bride bridge brief bright ' +
    'brilliant bring british broad broadcast brother brown brush bubble bucket budget bug ' +
    'build building bulb bull bullet bunch bundle burn burst bury bus bush business busy but ' +
    'butcher butter button buy buyer cabin cabinet cable cafe cage cake calendar calf call ' +
    'calm camel camera camp campaign campus can canal cancel cancer candidate candle candy ' +
    'cane cap capable capacity capital captain capture car carbon card care career careful ' +
    'careless carpet carrot carry cart cartoon carve case cash cast castle cat catch category ' +
    'cattle cause cave ceiling celebrate celebration cell cellar cent center central century ' +
    'ceremony certain chain chair chairman chalk challenge chamber champion chance change ' +
    'channel chapter character charge charity charm chart chase chat cheap cheat check cheek ' +
    'cheer cheese chef chemical chemistry chest chew chicken chief child childhood chin china ' +
    'chinese chip chocolate choice choose chop christian christmas church cigar cigarette ' +
    'cinema circle circuit citizen city civil claim clap class classic classmate classroom ' +
    'clay clean clear clerk clever click client cliff climate climb clinic clip clock close ' +
    'cloth clothe clothes clothing cloud cloudy club clue coach coal coast coat code coffee ' +
    'coin cold collar collect collection college colony color column comb combine come comedy ' +
    'comfort comfortable command comment commercial commit committee common communicate ' +
    'communication community companion company compare comparison compete competition complain ' +
    'complaint complete complex compose compound computer concentrate concept concern concert ' +
    'conclude conclusion concrete condition conduct conference confess confidence confident ' +
    'confirm conflict confuse confusion congratulate congress connect connection consider ' +
    'consist consistent constant construct construction consult consume consumer contact ' +
    'contain container content contest context continent continue continuous contract contrast ' +
    'contribute contribution control convenient convention conversation convert convince cook ' +
    'cookie cool cooperate cop cope copy cord core corn corner corporate corporation correct ' +
    'cost cottage cotton couch cough could council count counter country countryside county ' +
    'couple courage course court cousin cover cow crack craft crane crash crawl crazy cream ' +
    'create creation creative creature credit creek crew cricket crime criminal crisis crisp ' +
    'critic critical crop cross crowd crown crucial crude cruel cruise crush crust cry crystal ' +
    'cube cucumber cue culture cup cupboard cure curiosity curious curl currency current ' +
    'curtain curve cushion custom customer cut cute cycle dad daily dairy dam damage damp ' +
    'dance danger dangerous dare dark darkness darling dash data database date daughter dawn ' +
    'day dead deaf deal dealer dear death debate decade decay december decide decision deck ' +
    'declare decline decorate decrease deed deep deer defeat defend defense define definite ' +
    'degree delay delete delicate delicious delight deliver delivery demand democracy ' +
    'democratic dentist deny depart department departure depend dependent deposit depress ' +
    'depth describe description desert deserve design designer desire desk desperate despite ' +
    'dessert destination destroy destruction detail detect detective determine develop ' +
    'development device devil devote diagram dial diamond diary dictionary die diet differ ' +
    'difference different difficult difficulty dig digital dignity dimension dine dinner dip ' +
    'direct direction director dirt dirty disable disadvantage disagree disappear disappoint ' +
    'disaster disc discipline discount discover discovery discuss discussion disease disgust ' +
    'dish disk dismiss disorder display dispute distance distant distinct distinguish ' +
    'distribute distribution district disturb ditch dive diverse divide division divorce dizzy ' +
    'do dock doctor document dog doll dollar dolphin domain domestic dominant donate donkey ' +
    'door dose dot double dough dove down downstairs downtown downward dozen draft drag dragon ' +
    'drain drama dramatic draw drawer drawing dread dream dress drift drill drink drip drive ' +
    'driver drop drown drug drum drunk dry duck due dull dumb dump during dusk dust duty dwarf ' +
    'dye dynamic each eager eagle ear early earn earnest earth earthquake ease east eastern ' +
    'easy eat echo economic economics economy edge edit edition editor educate education ' +
    'effect effective efficiency efficient effort egg eight eighteen eighth eighty either ' +
    'elbow elder elect election electric electrical electricity electronic elegant element ' +
    'elementary elephant elevator eleven eliminate else elsewhere email embarrass embassy ' +
    'embrace emerge emergency emotion emotional emphasis emphasize empire employ employee ' +
    'employer employment empty enable encounter encourage end ending endless endure enemy ' +
    'energy enforce engage engine engineer engineering english enhance enjoy enormous enough ' +
    'ensure enter enterprise entertain entertainment enthusiasm entire entrance entry envelope ' +
    'environment environmental envy episode equal equation equip equipment era erase error ' +
    'escape especially essay essence essential establish estate estimate eternal europe ' +
    'european evaluate eve even evening event eventually ever every everybody everyday ' +
    'everyone everything everywhere evidence evident evil evolution evolve exact exam examine ' +
    'example exceed excellent except exception excess exchange excite excitement exciting ' +
    'exclude exclusive excuse execute executive exercise exist existence exit expand expansion ' +
    'expect expectation expense expensive experience experiment expert explain explanation ' +
    'explode explore explosion export expose express expression extend extension extensive ' +
    'extent external extra extraordinary extreme eye eyebrow fabric face facility fact factor ' +
    'factory faculty fade fail failure faint fair fairly fairy faith faithful fake fall false ' +
    'fame familiar family famous fan fancy fantastic far fare farewell farm farmer farther ' +
    'fashion fashionable fast fasten fat fatal fate father fault favor favorable favorite fax ' +
    'fear feast feather feature february federal fee feed feedback feel feeling fellow female ' +
    'fence ferry festival fetch fever few fiber fiction field fierce fifteen fifth fifty fig ' +
    'fight figure file fill film filter final finance financial find finding fine finger ' +
    'finish fire firm first fish fisherman fist fit five fix flag flame flash flat flavor flaw ' +
    'flee fleet flesh flexible flight flip float flock flood floor flour flow flower flu ' +
    'fluent fluid flush flute fly foam focus fog fold folk follow following fond food fool ' +
    'foolish foot football footstep for forbid force forecast forehead foreign foreigner ' +
    'forest forever forget forgive fork form formal format formation former formula forth ' +
    'fortune forty forum forward fossil found foundation fountain four fourteen fourth fox ' +
    'fraction fragile frame framework france frank free freedom freeze french frequent fresh ' +
    'friday fridge friend friendly friendship fright frighten frog from front frost frown ' +
    'frozen fruit fry fuel fulfill full fun function fund fundamental funeral funny fur ' +
    'furious furnace furniture further fury fuse fuss future gain galaxy gallery gallon gamble ' +
    'game gang gap garage garbage garden garlic gas gasoline gasp gate gather gay gaze gear ' +
    'gender gene general generate generation generous genetic genius gentle gentleman genuine ' +
    'geography geology geometry german germany gesture get ghost giant gift gifted girl give ' +
    'glad glance glare glass glide glimpse glitter global globe gloom gloomy glorious glory ' +
    'glove glow glue go goal goat god gold golden golf good goodbye goods goose gorgeous ' +
    'gossip govern government governor grab grace graceful grade gradual graduate grain gram ' +
    'grammar grand grandchild grandfather grandmother grant grape graph grasp grass grateful ' +
    'grave gravity gray graze grease great greed greedy greek green greet greeting grey grief ' +
    'grill grim grin grind grip groan grocery groom groove gross ground group grow growth ' +
    'guarantee guard guess guest guidance guide guideline guilt guilty guitar gulf gum gun gut ' +
    'guy gym habit habitat hail hair half hall halt ham hammer hand handful handle handsome ' +
    'hang happen happy harbor hard harden hardly hardship hardware harm harmful harmony harsh ' +
    'harvest haste hat hatch hate hatred haul have hawk hay hazard he head headache headline ' +
    'headquarters heal health healthy heap hear hearing heart heat heave heaven heavy hedge ' +
    'heel height heir helicopter hell hello helmet help helpful helpless hen hence her herb ' +
    'herd here heritage hero heroic herself hesitate hey hi hide high highlight highly highway ' +
    'hike hill him himself hint hip hire his historian historic historical history hit hive ' +
    'hobby hockey hold hole holiday hollow holy home homeland homeless homework honest honesty ' +
    'honey honor honorable hook hop hope hopeful hopeless horizon horizontal horn horrible ' +
    'horror horse hospital host hostage hostile hot hotel hound hour house household hover how ' +
    'however howl hub hug huge human humble humor humorous hundred hunger hungry hunt hunter ' +
    'hurry hurt husband hut ice icon icy idea ideal identical identify identity idiom idle if ' +
    'ignore ill illegal illness illustrate image imaginary imagination imagine imitate ' +
    'immediate immense immigrant immune impact implement implication imply import importance ' +
    'important impose impossible impress impression impressive improve improvement in ' +
    'incentive inch incident include including income incorporate increase increasingly ' +
    'incredible indeed independence independent index india indian indicate indication ' +
    'individual indoor industrial industry infant infect infection infer inferior infinite ' +
    'inflation influence inform informal information ingredient inhabit inhabitant inherit ' +
    'initial initiative inject injure injury ink inn inner innocent input inquire inquiry ' +
    'insect insert inside insight insist inspect inspection inspire install instance instant ' +
    'instead instinct institute institution instruct instruction instrument insult insurance ' +
    'insure intact integrate intellectual intelligence intelligent intend intense intensity ' +
    'intent intention interact interaction interest interesting interfere interior ' +
    'intermediate internal international internet interpret interpretation interrupt interval ' +
    'intervene interview intimate into introduce introduction invade invasion invent invention ' +
    'invest investigate investigation investment investor invisible invitation invite involve ' +
    'involvement inward iron ironic irony irregular irrelevant irritate island isolate issue ' +
    'it italian italy item its itself ivory jacket jail jam january japan japanese jar jaw ' +
    'jazz jealous jeans jelly jerk jet jewel jewelry job jog join joint joke jolly journal ' +
    'journalist journey joy joyful judge judgment juice juicy july jump junction june jungle ' +
    'junior junk jury just justice justify keen keep keeper kettle key keyboard kick kid ' +
    'kidnap kidney kill killer kilogram kilometer kind kindness king kingdom kiss kit kitchen ' +
    'kite kitten knee kneel knife knit knob knock knot know knowledge known lab label labor ' +
    'laboratory lace lack lad ladder lady lag lake lamb lame lamp lance land landing landlord ' +
    'landscape lane language lantern lap laptop large largely laser last late lately later ' +
    'latest latin latter laugh laughter launch laundry lava law lawn lawsuit lawyer lay layer ' +
    'lazy lead leader leadership leading leaf leak lean leap learn learned learning lease ' +
    'least leather leave lecture left leg legal legend legislation legitimate leisure lemon ' +
    'lend length lens less lesson lest let letter level lever liberal liberty library license ' +
    'lick lid lie life lifetime lift light lighten lighting lightning like likely likewise ' +
    'limb lime limit limitation limited limp line linear linen linger link lion lip liquid ' +
    'liquor list listen listener literacy literal literary literature litter little live ' +
    'lively liver living load loaf loan lobby local locate location lock lodge log logic ' +
    'logical lonely long look loop loose loosen lord lorry lose loss lost lot loud lounge love ' +
    'lovely lover low lower loyal loyalty luck lucky luggage lumber lump lunch lung lure ' +
    'luxury machine machinery mad madam magazine magic magical magnet magnetic magnificent ' +
    'maid mail main mainland mainly maintain maintenance major majority make maker makeup male ' +
    'mall mammal man manage management manager mandate mankind manner manual manufacture ' +
    'manufacturer many map maple marathon marble march margin marine mark market marketing ' +
    'marriage married marry mars marsh marvel marvelous mask mass massive master mat match ' +
    'mate material math mathematics matter mature maximum may maybe mayor me meadow meal mean ' +
    'meaning meaningful means meantime meanwhile measure measurement meat mechanic mechanical ' +
    'mechanism medal media medical medicine medieval medium meet meeting melody melon melt ' +
    'member membership memorial memory mend mental mention menu merchant mercy mere merely ' +
    'merge merit merry mess message messenger metal meter method metric mexican mexico ' +
    'microphone microscope microwave mid middle midnight midst might mighty migrate mild mile ' +
    'military milk mill millimeter million mimic mind mine mineral minimal minimize minimum ' +
    'minister ministry minor minority minus minute miracle mirror misery miss missile missing ' +
    'mission mist mistake mister misunderstand mix mixture moan mob mobile mock mode model ' +
    'moderate modern modest modify moist moisture mold molecule mom moment monday monetary ' +
    'money monitor monkey monster month monthly monument mood moon moral morality more ' +
    'moreover morning mortal mosquito moss most mostly motel mother motion motivate motive ' +
    'motor motorway mount mountain mouse mouth move movement movie much mud muddy mug multiple ' +
    'multiply mum murder murmur muscle museum mushroom music musical musician must mustard ' +
    'mute mutter mutual my myself mysterious mystery myth nail naked name namely nap napkin ' +
    'narrow nasty nation national native natural nature naughty naval navigate navy near ' +
    'nearby nearly neat necessary necessity neck necklace need needle negative neglect ' +
    'negotiate neighbor neighborhood neither nephew nerve nervous nest net network neutral ' +
    'never nevertheless new newly news newspaper next nice nick nickname niece night nightmare ' +
    'nine nineteen ninety ninth nitrogen no noble nobody nod noise noisy nominate none ' +
    'nonsense noodle noon nor norm normal normally north northern nose not notable note ' +
    'notebook nothing notice notify notion noun novel novelist november now nowadays nowhere ' +
    'nuclear nucleus numb number numerous nurse nursery nut nutrition nylon oak oar oasis oat ' +
    'oath obey object objection objective obligation oblige obscure observe observer obstacle ' +
    'obtain obvious occasion occasional occupation occupy occur occurrence ocean october odd ' +
    'odds odor of off offend offense offensive offer office officer official offset often oh ' +
    'oil okay old olive olympic omit on once one onion online only onto open opening opera ' +
    'operate operation operator opinion opponent opportunity oppose opposite opposition opt ' +
    'optical optimistic option or oral orange orbit orchard order orderly ordinary ore organ ' +
    'organic organism organization organize orient origin original originate ornament orphan ' +
    'other otherwise ought ounce our ours ourselves out outcome outdoor outer outfit outing ' +
    'outlet outline outlook output outrage outside outskirts outstanding outward oval oven ' +
    'over overall overcome overflow overhead overlap overlook overnight overseas overtake ' +
    'overthrow overtime owe owl own owner ownership ox oxygen oyster ozone pace pack package ' +
    'packet pad paddle page pain painful paint painter painting pair palace pale palm pan ' +
    'pancake panda panel panic pant pants papa paper parade paradise paragraph parallel parcel ' +
    'pardon parent park parliament parrot part partial participate particle particular partly ' +
    'partner partnership party pass passage passenger passion passive passport past paste pat ' +
    'patch patent path patience patient patrol patron pattern pause pave pavement paw pay ' +
    'payment pea peace peaceful peach peak peanut pear pearl peasant pebble pedal pedestrian ' +
    'peel peep peer peg pen penalty pencil pending penetrate penguin peninsula penny pension ' +
    'people pepper per perceive percent percentage perception perch perfect perform ' +
    'performance perfume perhaps peril period periodic perish permanent permission permit ' +
    'persist person personal personality personally personnel perspective persuade persuasion ' +
    'pest pet petal petition petrol petty phase phone photo photograph photographer phrase ' +
    'physical physician physics piano pick picnic picture pie piece pierce pig pigeon pile ' +
    'pill pillar pillow pilot pin pinch pine pink pint pioneer pipe pit pitch pity pizza place ' +
    'plain plan plane planet plank plant plantation plaster plastic plate platform play player ' +
    'playground plea plead pleasant please pleasure pledge plentiful plenty plight plot plow ' +
    'plug plum plumber plume plump plunge plural plus pocket pod poem poet poetry point poison ' +
    'poisonous poke polar pole police policeman policy polish polite political politician ' +
    'politics poll pollen pollute pollution pond ponder pony pool poor pop popcorn pope ' +
    'popular popularity population porch pore pork port portable porter portion portrait ' +
    'portray pose position positive possess possession possibility possible possibly post ' +
    'postage postcard poster postman postpone pot potato potential pottery pouch poultry pound ' +
    'pour poverty powder power powerful practical practice praise pray prayer preach precede ' +
    'precious precise precision predict prefer preference pregnant prejudice preliminary ' +
    'premier premise premium prepare prescribe presence present presentation preserve ' +
    'president press pressure prestige presumably presume pretend pretty prevail prevent ' +
    'previous prey price pride priest primary prime primitive prince princess principal ' +
    'principle print printer prior priority prison prisoner privacy private privilege prize ' +
    'probable probably probe problem procedure proceed process procession proclaim produce ' +
    'product production productive profession professional professor profile profit profound ' +
    'program progress prohibit project prominent promise promote prompt prone pronounce proof ' +
    'propaganda proper property prophet proportion proposal propose prospect prosper ' +
    'prosperity prosperous protect protection protein protest proud prove provide province ' +
    'provision provoke pub public publication publicity publish publisher pudding puddle puff ' +
    'pull pulse pump pumpkin punch punctual punish punishment pupil puppet puppy purchase pure ' +
    'purple purpose purse pursue pursuit push put puzzle pyramid qualify quality quantity ' +
    'quarrel quart quarter queen queer quench query quest question quick quiet quilt quit ' +
    'quite quiz quote rabbit race racial rack radar radial radiation radical radio radius rag ' +
    'rage raid rail railroad railway rain rainbow rainy raise rake rally ram ranch random ' +
    'range rank rapid rare rarely rash rat rate rather rating ratio rational rattle raw ray ' +
    'razor reach react reaction read reader readily reading ready real realistic reality ' +
    'realize really realm reap rear reason reasonable rebel rebellion recall receive receiver ' +
    'recent recently reception recession recipe recipient recite reckon recognize recommend ' +
    'recommendation record recorder recover recovery recreation recruit rectangle rectangular ' +
    'recycle red redeem reduce reduction reed reef reel refer reference refine reflect ' +
    'reflection reform refresh refrigerator refuge refugee refund refusal refuse regard ' +
    'regardless regime region regional register regret regular regulate regulation rehearse ' +
    'rein reinforce reject relate relation relationship relative relax release relevant ' +
    'reliable relief relieve religion religious reluctant rely remain remainder remains remark ' +
    'remarkable remedy remember remind remote removal remove render renew rent repair repeat ' +
    'repeatedly repel replace replacement reply report reporter represent representative ' +
    'reproduce republic reputation request require requirement rescue research researcher ' +
    'resemble resent reservation reserve reside residence resident resign resist resistance ' +
    'resistant resolute resolution resolve resort resource respect respective respond response ' +
    'responsibility responsible rest restaurant restless restore restrain restraint restrict ' +
    'restriction result resume retail retain retire retirement retreat return reveal revenge ' +
    'revenue reverse review revise revision revival revive revolt revolution revolutionary ' +
    'revolve reward rib ribbon rice rich rid riddle ride rider ridge ridiculous rifle right ' +
    'rigid rim ring rinse riot rip ripe ripple rise risk risky ritual rival river road roam ' +
    'roar roast rob robber robe robot robust rock rocket rod role roll roman romance romantic ' +
    'roof room root rope rose rot rotary rotate rotten rough roughly round route routine row ' +
    'royal rub rubber rubbish ruby rude rug ruin rule ruler rumor run runner rural rush russia ' +
    'russian rust rusty ruthless sack sacred sacrifice sad saddle sadly sadness safe safely ' +
    'safety sag sail sailor saint sake salad salary sale salesman salmon salon salt salty ' +
    'salute same sample sanction sand sandwich sandy sane sanitary satellite satire ' +
    'satisfaction satisfactory satisfy saturday sauce saucer sausage savage save saving saw ' +
    'say scale scan scandal scar scarce scarcely scare scarf scatter scene scenery scent ' +
    'schedule scheme scholar scholarship school science scientific scientist scissors scold ' +
    'scoop scope score scorn scout scramble scrap scrape scratch scream screen screw script ' +
    'scrub sculpture sea seal seam search season seat second secondary secret secretary ' +
    'section sector secure security see seed seek seem segment seize seldom select selection ' +
    'self selfish sell seller semester senate senator send senior sensation sense sensible ' +
    'sensitive sentence sentiment separate separation september sequence series serious sermon ' +
    'servant serve server service session set setting settle settlement seven seventeen ' +
    'seventh seventy several severe sew sex sexual shade shadow shaft shake shall shallow ' +
    'shame shampoo shape share shark sharp sharpen shatter shave she shed sheep sheer sheet ' +
    'shelf shell shelter shepherd sheriff shield shift shine shiny ship shirt shiver shock ' +
    'shoe shoot shop shopper shore short shortage shortcut shortly shot should shoulder shout ' +
    'shove shovel show shower shred shrewd shriek shrill shrimp shrine shrink shrug shudder ' +
    'shuffle shun shut shutter shuttle shy sibling sick sickness side sideways siege sigh ' +
    'sight sign signal signature significance significant silence silent silk silly silver ' +
    'similar similarity simple simplicity simplify simply simulate simultaneous sin since ' +
    'sincere sing singer single singular sink sip sir sister sit site situate situation six ' +
    'sixteen sixth sixty size skate skeleton sketch ski skill skilled skillful skim skin skip ' +
    'skirt skull sky slab slack slam slap slash slate slaughter slave slavery slay sled sleep ' +
    'sleepy sleeve slender slice slide slight slightly slim slime sling slip slipper slippery ' +
    'slit slogan slope slot slow slowly slum slumber slump sly smack small smart smash smell ' +
    'smile smog smoke smooth snack snail snake snap snare snatch sneak sneeze sniff snore snow ' +
    'so soak soap soar sob sober soccer social socialism socialist society sock soda sodium ' +
    'sofa soft soften software soil solar soldier sole solely solemn solid solitary solo ' +
    'solution solve some somebody somehow someone something sometime sometimes somewhat ' +
    'somewhere son song soon soothe sophisticated sore sorrow sorry sort soul sound soup sour ' +
    'source south southern souvenir sow space spacecraft spaceship spade spain span spanish ' +
    'spare spark sparkle sparrow spatial speak speaker spear special specialist specialize ' +
    'species specific specify specimen spectacle spectacular spectator spectrum speculate ' +
    'speech speed spell spelling spend sphere spice spicy spider spill spin spine spiral ' +
    'spirit spiritual spit spite splash splendid split spoil spoke spokesman sponge sponsor ' +
    'spontaneous spoon sport spot spouse spray spread spring sprinkle sprint sprout spur spy ' +
    'squad square squash squat squeeze squirrel stab stability stable stack stadium staff ' +
    'stage stagger stain stair staircase stake stale stalk stall stamp stand standard ' +
    'standpoint staple star stare stark start startle starve state statement statesman static ' +
    'station stationary statistics statue status stay steady steak steal steam steel steep ' +
    'steer stem step stereo stern stew stick sticky stiff still stimulate sting stink stir ' +
    'stitch stock stocking stomach stone stool stoop stop storage store storey stork storm ' +
    'story stout stove straight straighten strain strand strange stranger strap strategy straw ' +
    'strawberry stray streak stream street strength strengthen stress stretch strict stride ' +
    'strike striking string strip stripe strive stroke stroll strong strongly structure ' +
    'struggle stubborn stuck student studio study stuff stumble stump stun stupid sturdy style ' +
    'subject subjective submarine submit subordinate subscribe subsequent substance ' +
    'substantial substitute subtract suburb subway succeed success successful succession ' +
    'successive such suck sudden suddenly sue suffer sufficient sugar suggest suggestion ' +
    'suicide suit suitable suite sulfur sum summarize summary summer summit summon sun sunday ' +
    'sunflower sunlight sunny sunrise sunset sunshine super superb superficial superior ' +
    'supermarket supervise supper supplement supply support suppose supreme sure surely surf ' +
    'surface surge surgeon surgery surname surpass surplus surprise surrender surround ' +
    'surroundings survey survival survive suspect suspend suspicion suspicious sustain swallow ' +
    'swamp swan swap swarm sway swear sweat sweater sweep sweet swell swift swim swing switch ' +
    'sword syllable symbol sympathetic sympathize sympathy symptom system systematic table ' +
    'tablet tackle tact tag tail tailor take tale talent talk tall tame tan tangle tank tap ' +
    'tape target tariff task taste tasty tattoo tax taxi tea teach teacher team tear tease ' +
    'technical technician technique technology tedious teenager teeth telegram telephone ' +
    'telescope television tell temper temperature temple tempo temporary tempt temptation ten ' +
    'tenant tend tendency tender tennis tense tension tent tenth term terminal terminate ' +
    'terrace terrible terrific terrify territory terror terrorist test testify testimony text ' +
    'textbook textile texture than thank thanksgiving that thaw the theater theatre theft ' +
    'their theirs them theme themselves then theology theoretical theory therapy there thereby ' +
    'therefore thermal thermometer these thesis they thick thickness thief thigh thin thing ' +
    'think third thirst thirsty thirteen thirty this thorn thorough those though thought ' +
    'thoughtful thousand thread threat threaten three threshold thrift thrill thrive throat ' +
    'throne throng through throughout throw thrust thumb thunder thursday thus tick ticket ' +
    'tickle tide tidy tie tiger tight tighten tile till tilt timber time timely timid tin tiny ' +
    'tip tiptoe tire tired tiresome tissue title to toad toast tobacco today toe together toil ' +
    'toilet token tolerate toll tomato tomb tomorrow ton tone tongue tonight too tool tooth ' +
    'top topic torch torment tornado torpedo torrent torture toss total touch tough tour ' +
    'tourism tourist tournament tow toward towards towel tower town toxic toy trace track ' +
    'tract tractor trade trademark tradition traditional traffic tragedy tragic trail trailer ' +
    'train trainer training trait traitor tram tramp trample tranquil transact transaction ' +
    'transfer transform transit transition translate translation transmit transparent ' +
    'transplant transport trap trash trauma travel traveler tray tread treason treasure ' +
    'treasury treat treatment treaty tree trek tremble tremendous trench trend trial triangle ' +
    'tribe tribute trick trickle trifle trigger trim trio trip triple triumph trivial trolley ' +
    'troop trophy tropical trouble trough trousers trout truck true truly trumpet trunk trust ' +
    'truth try tub tube tuck tuesday tug tuition tulip tumble tumor tuna tune tunnel turbine ' +
    'turf turkey turmoil turn turning turnover turtle tutor twelve twenty twice twig twilight ' +
    'twin twinkle twist two type typical tyrant ugly ultimate ultra umbrella unable unanimous ' +
    'unaware uncle uncover under undergo undergraduate underground underline underlying ' +
    'undermine underneath understand understanding undertake undo undoubtedly uneasy ' +
    'unemployed unemployment unexpected unfair unfold unfortunate unfortunately unhappy ' +
    'uniform unify union unique unit unite unity universal universe university unjust unknown ' +
    'unless unlike unlikely unload unlock unlucky unnecessary unpleasant unrest unsafe ' +
    'unsatisfactory until unusual unwilling up update upgrade uphold upon upper upright uproar ' +
    'upset upside upstairs upstream upward urban urge urgent us usage use used useful useless ' +
    'user usual usually utility utilize utmost utter vacant vacation vacuum vain valid valley ' +
    'valuable value valve van vanish vanity vapor variable variation variety various vary vase ' +
    'vast vegetable vehicle veil vein velocity velvet vendor venture venue verb verbal verdict ' +
    'verge verify versatile verse version versus vertical very vessel vest veteran veto via ' +
    'viable vibrant vibrate vice vicinity vicious victim victory video view viewer viewpoint ' +
    'vigorous viking villa village villain vine vinegar vintage violate violation violence ' +
    'violent violet violin virgin virtual virtue virus visa visible vision visit visitor ' +
    'visual vital vitamin vivid vocabulary vocal vocation vogue voice void volcano volleyball ' +
    'volt voltage volume voluntary volunteer vomit vote voter vouch vow vowel voyage vulgar ' +
    'vulnerable wad wade wafer waffle wag wage wagon waist wait waiter waitress waive wake ' +
    'walk wall wallet walnut wander want war ward warden wardrobe warehouse warfare warm ' +
    'warmth warn warning warrant warrior wary wash wasp waste watch water waterfall waterproof ' +
    'watt wave waver wax way we weak weaken weakness wealth wealthy weapon wear weary weather ' +
    'weave web wedding wedge wednesday weed week weekday weekend weekly weep weigh weight ' +
    'weird welcome weld welfare well west western wet whale wharf what whatever wheat wheel ' +
    'when whenever where whereas whereby wherever whether which whichever while whim whip ' +
    'whirl whisker whiskey whisper whistle white who whoever whole wholesale wholesome wholly ' +
    'whom whose why wick wicked wide widen widespread widow width wield wife wild wilderness ' +
    'wildlife will willing willow win wince wind window windy wine wing wink winner winter ' +
    'wipe wire wireless wisdom wise wish wit witch with withdraw wither withhold within ' +
    'without witness witty wizard wobble woe wolf woman wonder wonderful wood wooden wool word ' +
    'work worker workshop world worldwide worm worry worse worship worst worth worthless ' +
    'worthy would wound wrap wrath wreath wreck wrench wrestle wretch wring wrinkle wrist ' +
    'write writer wrong wrote wrought yard yarn yawn year yearly yearn yeast yell yellow yes ' +
    'yesterday yet yield yoga yogurt yoke yolk yonder you young youngster your yours yourself ' +
    'youth zebra zero zest zigzag zinc zip zone zoo'
  ).split(' '),
]);

export function isCommonEnglishWord(word: string): boolean {
  const lower = word.trim().toLowerCase().replaceAll('\u2019', "'");
  if (!lower) return false;
  if (COMMON_ENGLISH_BASE_WORDS.has(lower)) return true;
  // Check simple regular inflections of common base words
  if (lower.endsWith("'s") && COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -2))) return true;
  if (lower.endsWith('ies') && lower.length > 4 && COMMON_ENGLISH_BASE_WORDS.has(`${lower.slice(0, -3)}y`)) return true;
  if (lower.endsWith('es') && lower.length > 3 && (COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -2)) || COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -1)))) return true;
  if (lower.endsWith('s') && lower.length > 3 && !lower.endsWith('ss') && COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -1))) return true;
  if (lower.endsWith('ied') && lower.length > 4 && COMMON_ENGLISH_BASE_WORDS.has(`${lower.slice(0, -3)}y`)) return true;
  if (lower.endsWith('ed') && lower.length > 4) {
    const stem = lower.slice(0, -2);
    if (COMMON_ENGLISH_BASE_WORDS.has(stem) || COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -1))) return true;
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && COMMON_ENGLISH_BASE_WORDS.has(stem.slice(0, -1))) return true;
  }
  if (lower.endsWith('ing') && lower.length > 5) {
    const stem = lower.slice(0, -3);
    if (COMMON_ENGLISH_BASE_WORDS.has(stem) || COMMON_ENGLISH_BASE_WORDS.has(`${stem}e`)) return true;
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && COMMON_ENGLISH_BASE_WORDS.has(stem.slice(0, -1))) return true;
  }
  if (lower.endsWith('ily') && lower.length > 5 && COMMON_ENGLISH_BASE_WORDS.has(`${lower.slice(0, -3)}y`)) return true;
  if (lower.endsWith('ly') && lower.length > 4 && COMMON_ENGLISH_BASE_WORDS.has(lower.slice(0, -2))) return true;
  if (lower.endsWith('er') && lower.length > 4) {
    const stem = lower.slice(0, -2);
    if (COMMON_ENGLISH_BASE_WORDS.has(stem) || COMMON_ENGLISH_BASE_WORDS.has(`${stem}e`)) return true;
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && COMMON_ENGLISH_BASE_WORDS.has(stem.slice(0, -1))) return true;
  }
  if (lower.endsWith('est') && lower.length > 5) {
    const stem = lower.slice(0, -3);
    if (COMMON_ENGLISH_BASE_WORDS.has(stem) || COMMON_ENGLISH_BASE_WORDS.has(`${stem}e`)) return true;
  }
  return false;
}

function isTopBasicSightWord(lower: string): boolean {
  if (TOP_BASIC_SIGHT_WORDS.has(lower)) return true;
  if (lower.endsWith("'s") && TOP_BASIC_SIGHT_WORDS.has(lower.slice(0, -2))) return true;
  if (lower.endsWith('s') && lower.length > 3 && TOP_BASIC_SIGHT_WORDS.has(lower.slice(0, -1))) return true;
  if (lower.endsWith('ed') && lower.length > 4 && (TOP_BASIC_SIGHT_WORDS.has(lower.slice(0, -2)) || TOP_BASIC_SIGHT_WORDS.has(lower.slice(0, -1)))) return true;
  if (lower.endsWith('ing') && lower.length > 5 && (TOP_BASIC_SIGHT_WORDS.has(lower.slice(0, -3)) || TOP_BASIC_SIGHT_WORDS.has(`${lower.slice(0, -3)}e`))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// ARPAbet Phoneme Mapping Tables (US IPA, Respelling, TTS Speak Cues)
// ---------------------------------------------------------------------------

interface PhoneInfo {
  ipaStressed: string;
  ipaUnstressed: string;
  respStressed: string;
  respUnstressed: string;
  cueSyllable: string;
  cueSolo: string;
  isVowel: boolean;
}

const PHONE_TABLE: Readonly<Record<string, PhoneInfo>> = {
  AA: { ipaStressed: 'ɑː', ipaUnstressed: 'ɑː', respStressed: 'ah', respUnstressed: 'ah', cueSyllable: 'ah', cueSolo: 'ah', isVowel: true },
  AE: { ipaStressed: 'æ', ipaUnstressed: 'æ', respStressed: 'a', respUnstressed: 'a', cueSyllable: 'a', cueSolo: 'aa', isVowel: true },
  AH: { ipaStressed: 'ʌ', ipaUnstressed: 'ə', respStressed: 'uh', respUnstressed: 'uh', cueSyllable: 'uh', cueSolo: 'uh', isVowel: true },
  AO: { ipaStressed: 'ɔː', ipaUnstressed: 'ɔː', respStressed: 'aw', respUnstressed: 'aw', cueSyllable: 'aw', cueSolo: 'aw', isVowel: true },
  AW: { ipaStressed: 'aʊ', ipaUnstressed: 'aʊ', respStressed: 'ow', respUnstressed: 'ow', cueSyllable: 'ow', cueSolo: 'ow', isVowel: true },
  AY: { ipaStressed: 'aɪ', ipaUnstressed: 'aɪ', respStressed: 'eye', respUnstressed: 'eye', cueSyllable: 'igh', cueSolo: 'eye', isVowel: true },
  EH: { ipaStressed: 'ɛ', ipaUnstressed: 'ɛ', respStressed: 'eh', respUnstressed: 'eh', cueSyllable: 'eh', cueSolo: 'eh', isVowel: true },
  ER: { ipaStressed: 'ɜːr', ipaUnstressed: 'ər', respStressed: 'ur', respUnstressed: 'er', cueSyllable: 'er', cueSolo: 'er', isVowel: true },
  EY: { ipaStressed: 'eɪ', ipaUnstressed: 'eɪ', respStressed: 'ay', respUnstressed: 'ay', cueSyllable: 'ay', cueSolo: 'ay', isVowel: true },
  IH: { ipaStressed: 'ɪ', ipaUnstressed: 'ɪ', respStressed: 'ih', respUnstressed: 'ih', cueSyllable: 'ih', cueSolo: 'ih', isVowel: true },
  IY: { ipaStressed: 'iː', ipaUnstressed: 'i', respStressed: 'ee', respUnstressed: 'ee', cueSyllable: 'ee', cueSolo: 'ee', isVowel: true },
  OW: { ipaStressed: 'oʊ', ipaUnstressed: 'oʊ', respStressed: 'oh', respUnstressed: 'oh', cueSyllable: 'oh', cueSolo: 'oh', isVowel: true },
  OY: { ipaStressed: 'ɔɪ', ipaUnstressed: 'ɔɪ', respStressed: 'oy', respUnstressed: 'oy', cueSyllable: 'oy', cueSolo: 'oy', isVowel: true },
  UH: { ipaStressed: 'ʊ', ipaUnstressed: 'ʊ', respStressed: 'uu', respUnstressed: 'uu', cueSyllable: 'oo', cueSolo: 'oo', isVowel: true },
  UW: { ipaStressed: 'uː', ipaUnstressed: 'uː', respStressed: 'oo', respUnstressed: 'oo', cueSyllable: 'oo', cueSolo: 'oo', isVowel: true },
  B: { ipaStressed: 'b', ipaUnstressed: 'b', respStressed: 'b', respUnstressed: 'b', cueSyllable: 'b', cueSolo: 'buh', isVowel: false },
  CH: { ipaStressed: 'tʃ', ipaUnstressed: 'tʃ', respStressed: 'ch', respUnstressed: 'ch', cueSyllable: 'ch', cueSolo: 'chuh', isVowel: false },
  D: { ipaStressed: 'd', ipaUnstressed: 'd', respStressed: 'd', respUnstressed: 'd', cueSyllable: 'd', cueSolo: 'duh', isVowel: false },
  DH: { ipaStressed: 'ð', ipaUnstressed: 'ð', respStressed: 'th', respUnstressed: 'th', cueSyllable: 'th', cueSolo: 'the', isVowel: false },
  F: { ipaStressed: 'f', ipaUnstressed: 'f', respStressed: 'f', respUnstressed: 'f', cueSyllable: 'f', cueSolo: 'fuh', isVowel: false },
  G: { ipaStressed: 'g', ipaUnstressed: 'g', respStressed: 'g', respUnstressed: 'g', cueSyllable: 'g', cueSolo: 'guh', isVowel: false },
  HH: { ipaStressed: 'h', ipaUnstressed: 'h', respStressed: 'h', respUnstressed: 'h', cueSyllable: 'h', cueSolo: 'huh', isVowel: false },
  JH: { ipaStressed: 'dʒ', ipaUnstressed: 'dʒ', respStressed: 'j', respUnstressed: 'j', cueSyllable: 'j', cueSolo: 'juh', isVowel: false },
  K: { ipaStressed: 'k', ipaUnstressed: 'k', respStressed: 'k', respUnstressed: 'k', cueSyllable: 'k', cueSolo: 'kuh', isVowel: false },
  L: { ipaStressed: 'l', ipaUnstressed: 'l', respStressed: 'l', respUnstressed: 'l', cueSyllable: 'l', cueSolo: 'luh', isVowel: false },
  M: { ipaStressed: 'm', ipaUnstressed: 'm', respStressed: 'm', respUnstressed: 'm', cueSyllable: 'm', cueSolo: 'muh', isVowel: false },
  N: { ipaStressed: 'n', ipaUnstressed: 'n', respStressed: 'n', respUnstressed: 'n', cueSyllable: 'n', cueSolo: 'nuh', isVowel: false },
  NG: { ipaStressed: 'ŋ', ipaUnstressed: 'ŋ', respStressed: 'ng', respUnstressed: 'ng', cueSyllable: 'ng', cueSolo: 'ing', isVowel: false },
  P: { ipaStressed: 'p', ipaUnstressed: 'p', respStressed: 'p', respUnstressed: 'p', cueSyllable: 'p', cueSolo: 'puh', isVowel: false },
  R: { ipaStressed: 'r', ipaUnstressed: 'r', respStressed: 'r', respUnstressed: 'r', cueSyllable: 'r', cueSolo: 'ruh', isVowel: false },
  S: { ipaStressed: 's', ipaUnstressed: 's', respStressed: 's', respUnstressed: 's', cueSyllable: 's', cueSolo: 'suh', isVowel: false },
  SH: { ipaStressed: 'ʃ', ipaUnstressed: 'ʃ', respStressed: 'sh', respUnstressed: 'sh', cueSyllable: 'sh', cueSolo: 'shuh', isVowel: false },
  T: { ipaStressed: 't', ipaUnstressed: 't', respStressed: 't', respUnstressed: 't', cueSyllable: 't', cueSolo: 'tuh', isVowel: false },
  TH: { ipaStressed: 'θ', ipaUnstressed: 'θ', respStressed: 'th', respUnstressed: 'th', cueSyllable: 'th', cueSolo: 'thuh', isVowel: false },
  V: { ipaStressed: 'v', ipaUnstressed: 'v', respStressed: 'v', respUnstressed: 'v', cueSyllable: 'v', cueSolo: 'vuh', isVowel: false },
  W: { ipaStressed: 'w', ipaUnstressed: 'w', respStressed: 'w', respUnstressed: 'w', cueSyllable: 'w', cueSolo: 'wuh', isVowel: false },
  Y: { ipaStressed: 'j', ipaUnstressed: 'j', respStressed: 'y', respUnstressed: 'y', cueSyllable: 'y', cueSolo: 'yuh', isVowel: false },
  Z: { ipaStressed: 'z', ipaUnstressed: 'z', respStressed: 'z', respUnstressed: 'z', cueSyllable: 'z', cueSolo: 'zuh', isVowel: false },
  ZH: { ipaStressed: 'ʒ', ipaUnstressed: 'ʒ', respStressed: 'zh', respUnstressed: 'zh', cueSyllable: 'zh', cueSolo: 'zhuh', isVowel: false },
};

function stripStress(phone: string): string {
  const last = phone.charCodeAt(phone.length - 1);
  return last >= 48 && last <= 50 ? phone.slice(0, -1) : phone;
}

function getStress(phone: string): 0 | 1 | 2 | -1 {
  const last = phone.charCodeAt(phone.length - 1);
  if (last === 48) return 0;
  if (last === 49) return 1;
  if (last === 50) return 2;
  return -1;
}

function isVowelPhone(phone: string): boolean {
  return getStress(phone) !== -1;
}

function phoneToIpa(phone: string): string {
  const stress = getStress(phone);
  const base = stress === -1 ? phone : phone.slice(0, -1);
  const info = PHONE_TABLE[base];
  if (!info) return '';
  return stress === 0 ? info.ipaUnstressed : info.ipaStressed;
}

function phonesToIpa(phones: readonly string[]): string {
  let out = '';
  for (let i = 0; i < phones.length; i += 1) {
    out += phoneToIpa(phones[i]);
  }
  return out;
}

function phonesToRespelling(phones: readonly string[], uppercase = false): string {
  let out = '';
  for (let i = 0; i < phones.length; i += 1) {
    const stress = getStress(phones[i]);
    const base = stress === -1 ? phones[i] : phones[i].slice(0, -1);
    const info = PHONE_TABLE[base];
    if (!info) continue;
    // Special smooth respelling for common combinations
    if (base === 'Y' && i + 1 < phones.length && stripStress(phones[i + 1]) === 'UW') {
      out += 'yoo';
      i += 1;
      continue;
    }
    if (base === 'AA' && i + 1 < phones.length && phones[i + 1] === 'R') {
      out += 'ar';
      i += 1;
      continue;
    }
    if (base === 'AO' && i + 1 < phones.length && phones[i + 1] === 'R') {
      out += 'or';
      i += 1;
      continue;
    }
    if (base === 'EH' && i + 1 < phones.length && phones[i + 1] === 'R') {
      out += 'air';
      i += 1;
      continue;
    }
    if (base === 'IH' && i + 1 < phones.length && phones[i + 1] === 'R') {
      out += 'eer';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && i + 1 < phones.length && phones[i + 1] === 'L' && i + 1 === phones.length - 1) {
      out += 'ul';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && i + 1 < phones.length && phones[i + 1] === 'N' && i + 1 === phones.length - 1) {
      out += 'un';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && i + 1 < phones.length && phones[i + 1] === 'S' && i + 1 === phones.length - 1) {
      out += 'us';
      i += 1;
      continue;
    }
    if (base === 'AA' && i + 1 < phones.length && (phones[i + 1] === 'M' || phones[i + 1] === 'N' || phones[i + 1] === 'T' || phones[i + 1] === 'K' || phones[i + 1] === 'L')) {
      out += 'o';
      continue;
    }
    out += stress === 0 ? info.respUnstressed : info.respStressed;
  }
  return uppercase ? out.toUpperCase() : out;
}

function phonesToSpeakCue(phones: readonly string[], soloChunk = false): string {
  if (phones.length === 0) return '';
  if (soloChunk && phones.length === 1) {
    const base = stripStress(phones[0]);
    return PHONE_TABLE[base]?.cueSolo ?? '';
  }
  // If chunk has only consonants (e.g. "sh", "ch", "kw"), give it a short vowel tail so TTS speaks it instead of spelling letters.
  const hasVowel = phones.some(isVowelPhone);
  if (!hasVowel) {
    let prefix = '';
    for (const p of phones) {
      prefix += PHONE_TABLE[stripStress(p)]?.cueSyllable ?? '';
    }
    return `${prefix}uh`;
  }
  // Construct clean phonetic English syllable for TTS
  let out = '';
  for (let i = 0; i < phones.length; i += 1) {
    const stress = getStress(phones[i]);
    const base = stress === -1 ? phones[i] : phones[i].slice(0, -1);
    const next = i + 1 < phones.length ? stripStress(phones[i + 1]) : '';
    if (base === 'Y' && next === 'UW') {
      out += 'yoo';
      i += 1;
      continue;
    }
    if (base === 'AA' && next === 'R') {
      out += 'ar';
      i += 1;
      continue;
    }
    if (base === 'AO' && next === 'R') {
      out += 'or';
      i += 1;
      continue;
    }
    if (base === 'EH' && next === 'R') {
      out += 'air';
      i += 1;
      continue;
    }
    if (base === 'IH' && next === 'R') {
      out += 'ear';
      i += 1;
      continue;
    }
    if (base === 'AY') {
      out += i === 0 && i === phones.length - 1 ? 'eye' : 'igh';
      continue;
    }
    if (base === 'AA' && next && next !== 'R') {
      out += 'o';
      continue;
    }
    if (base === 'AE' && next) {
      out += 'a';
      continue;
    }
    if (base === 'EH' && next) {
      out += 'e';
      continue;
    }
    if (base === 'IH' && next) {
      out += 'i';
      continue;
    }
    if (base === 'AH' && stress === 0 && next === 'L' && i + 1 === phones.length - 1) {
      out += 'ull';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && next === 'N' && i + 1 === phones.length - 1) {
      out += 'un';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && next === 'S' && i + 1 === phones.length - 1) {
      out += 'us';
      i += 1;
      continue;
    }
    if (base === 'AH' && stress === 0 && next === 'M' && i + 1 === phones.length - 1) {
      out += 'um';
      i += 1;
      continue;
    }
    out += PHONE_TABLE[base]?.cueSyllable ?? '';
  }
  return out;
}

// ---------------------------------------------------------------------------
// Morphological Inflection & Prefix Derivation (matches build script losslessly)
// ---------------------------------------------------------------------------

const SIBILANTS = new Set(['S', 'Z', 'SH', 'ZH', 'CH', 'JH']);
const VOICELESS_OBSTRUENTS = new Set(['P', 'T', 'K', 'F', 'TH']);
const ALVEOLAR_STOPS = new Set(['T', 'D']);

const PRODUCTIVE_PREFIXES: ReadonlyArray<[string, readonly string[]]> = [
  ['counter', ['K', 'AW2', 'N', 'T', 'ER0']],
  ['under', ['AH2', 'N', 'D', 'ER0']],
  ['super', ['S', 'UW2', 'P', 'ER0']],
  ['inter', ['IH2', 'N', 'T', 'ER0']],
  ['multi', ['M', 'AH2', 'L', 'T', 'IY0']],
  ['over', ['OW2', 'V', 'ER0']],
  ['anti', ['AE2', 'N', 'T', 'IY0']],
  ['semi', ['S', 'EH2', 'M', 'IY0']],
  ['non', ['N', 'AA2', 'N']],
  ['pre', ['P', 'R', 'IY2']],
  ['mis', ['M', 'IH2', 'S']],
  ['dis', ['D', 'IH2', 'S']],
  ['sub', ['S', 'AH2', 'B']],
  ['out', ['AW2', 'T']],
  ['un', ['AH0', 'N']],
  ['re', ['R', 'IY2']],
];

function deriveInflectedPhones(word: string): string[] | null {
  // Handle possessive `'s`
  if (word.endsWith("'s") && word.length > 3) {
    const base = lookupDictPhones(word.slice(0, -2));
    if (base && base.length > 0) {
      const last = base[base.length - 1];
      if (SIBILANTS.has(last)) return [...base, 'IH0', 'Z'];
      if (VOICELESS_OBSTRUENTS.has(last)) return [...base, 'S'];
      return [...base, 'Z'];
    }
  }

  const candidates: Array<[string, string]> = [];

  if (word.endsWith('ies') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'S']);
  }
  if (word.endsWith('es') && word.length > 3) {
    candidates.push([word.slice(0, -2), 'S']);
    candidates.push([word.slice(0, -1), 'S']);
  }
  if (word.endsWith('s') && word.length > 2 && !word.endsWith('ss')) {
    candidates.push([word.slice(0, -1), 'S']);
  }

  if (word.endsWith('ied') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'ED']);
  }
  if (word.endsWith('ed') && word.length > 3) {
    const stem = word.slice(0, -2);
    candidates.push([stem, 'ED']);
    candidates.push([word.slice(0, -1), 'ED']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ED']);
    }
  }

  if (word.endsWith('ing') && word.length > 4) {
    const stem = word.slice(0, -3);
    candidates.push([stem, 'ING']);
    candidates.push([`${stem}e`, 'ING']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ING']);
    }
  }

  if (word.endsWith('ily') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'LY']);
  }
  if (word.endsWith('ly') && word.length > 4) {
    candidates.push([word.slice(0, -2), 'LY']);
  }

  if (word.endsWith('iness') && word.length > 6) {
    candidates.push([`${word.slice(0, -5)}y`, 'NESS']);
  }
  if (word.endsWith('ness') && word.length > 5) {
    candidates.push([word.slice(0, -4), 'NESS']);
  }

  if (word.endsWith('ier') && word.length > 4) {
    candidates.push([`${word.slice(0, -3)}y`, 'ER']);
  }
  if (word.endsWith('er') && word.length > 4) {
    const stem = word.slice(0, -2);
    candidates.push([stem, 'ER']);
    candidates.push([`${stem}e`, 'ER']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'ER']);
    }
  }

  if (word.endsWith('iest') && word.length > 5) {
    candidates.push([`${word.slice(0, -4)}y`, 'EST']);
  }
  if (word.endsWith('est') && word.length > 5) {
    const stem = word.slice(0, -3);
    candidates.push([stem, 'EST']);
    candidates.push([`${stem}e`, 'EST']);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push([stem.slice(0, -1), 'EST']);
    }
  }

  if (word.endsWith('ment') && word.length > 6) {
    candidates.push([word.slice(0, -4), 'MENT']);
  }
  if (word.endsWith('ful') && word.length > 5) {
    candidates.push([word.slice(0, -3), 'FUL']);
  }
  if (word.endsWith('less') && word.length > 6) {
    candidates.push([word.slice(0, -4), 'LESS']);
  }

  for (const [base, kind] of candidates) {
    if (!base || base === word) continue;
    const basePhones = lookupDictPhones(base);
    if (!basePhones || basePhones.length === 0) continue;
    const last = basePhones[basePhones.length - 1];
    if (kind === 'S') {
      if (SIBILANTS.has(last)) return [...basePhones, 'IH0', 'Z'];
      if (VOICELESS_OBSTRUENTS.has(last)) return [...basePhones, 'S'];
      return [...basePhones, 'Z'];
    }
    if (kind === 'ED') {
      if (ALVEOLAR_STOPS.has(last)) return [...basePhones, 'IH0', 'D'];
      if (VOICELESS_OBSTRUENTS.has(last)) return [...basePhones, 'T'];
      return [...basePhones, 'D'];
    }
    if (kind === 'ING') return [...basePhones, 'IH0', 'NG'];
    if (kind === 'LY') return [...basePhones, 'L', 'IY0'];
    if (kind === 'NESS') return [...basePhones, 'N', 'AH0', 'S'];
    if (kind === 'ER') return [...basePhones, 'ER0'];
    if (kind === 'EST') return [...basePhones, 'AH0', 'S', 'T'];
    if (kind === 'MENT') return [...basePhones, 'M', 'AH0', 'N', 'T'];
    if (kind === 'FUL') return [...basePhones, 'F', 'AH0', 'L'];
    if (kind === 'LESS') return [...basePhones, 'L', 'AH0', 'S'];
  }

  // Try productive prefixes (e.g. "un-believability", "over-analyze", "re-evaluate")
  for (const [prefix, prefixPhones] of PRODUCTIVE_PREFIXES) {
    if (word.startsWith(prefix) && word.length >= prefix.length + 4) {
      const rest = word.slice(prefix.length);
      const restPhones = lookupDictPhones(rest);
      if (restPhones && restPhones.length > 0) {
        return [...prefixPhones, ...restPhones];
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Heuristic Rule-Based G2P Fallback (for rare/coined OOV words)
// ---------------------------------------------------------------------------

const HEURISTIC_RULES: ReadonlyArray<[string, readonly string[]]> = [
  ['tious', ['SH', 'AH0', 'S']],
  ['cious', ['SH', 'AH0', 'S']],
  ['tion', ['SH', 'AH0', 'N']],
  ['sion', ['ZH', 'AH0', 'N']],
  ['ture', ['CH', 'ER0']],
  ['cial', ['SH', 'AH0', 'L']],
  ['tial', ['SH', 'AH0', 'L']],
  ['eigh', ['EY0']],
  ['ough', ['OW0']],
  ['augh', ['AO0']],
  ['igh', ['AY0']],
  ['tch', ['CH']],
  ['dge', ['JH']],
  ['eau', ['OW0']],
  ['ous', ['AH0', 'S']],
  ['ph', ['F']],
  ['ch', ['CH']],
  ['sh', ['SH']],
  ['th', ['TH']],
  ['wh', ['W']],
  ['ck', ['K']],
  ['ng', ['NG']],
  ['qu', ['K', 'W']],
  ['gh', []],
  ['ee', ['IY0']],
  ['ea', ['IY0']],
  ['ai', ['EY0']],
  ['ay', ['EY0']],
  ['oa', ['OW0']],
  ['ow', ['OW0']],
  ['oo', ['UW0']],
  ['ou', ['AW0']],
  ['oi', ['OY0']],
  ['oy', ['OY0']],
  ['au', ['AO0']],
  ['aw', ['AO0']],
  ['ei', ['IY0']],
  ['ey', ['IY0']],
  ['ie', ['IY0']],
  ['eu', ['Y', 'UW0']],
  ['ew', ['UW0']],
  ['ue', ['UW0']],
  ['ui', ['UW0']],
  ['ae', ['EH0']],
  ['ar', ['AA0', 'R']],
  ['er', ['ER0']],
  ['ir', ['ER0']],
  ['or', ['AO0', 'R']],
  ['ur', ['ER0']],
];

function heuristicG2P(word: string): string[] {
  const w = word.replaceAll("'", '');
  const phones: string[] = [];
  let i = 0;

  while (i < w.length) {
    // Word-initial silent consonant pairs
    if (i === 0) {
      if (w.startsWith('kn')) { phones.push('N'); i += 2; continue; }
      if (w.startsWith('wr')) { phones.push('R'); i += 2; continue; }
      if (w.startsWith('gn')) { phones.push('N'); i += 2; continue; }
      if (w.startsWith('ps')) { phones.push('S'); i += 2; continue; }
      if (w.startsWith('pn')) { phones.push('N'); i += 2; continue; }
      if (w.startsWith('mn')) { phones.push('N'); i += 2; continue; }
    }

    // Trailing -le after consonant
    if (i === w.length - 2 && w.endsWith('le') && i > 0 && !'aeiou'.includes(w[i - 1])) {
      phones.push('AH0', 'L');
      i += 2;
      continue;
    }

    // Trailing silent -e after consonant (when word already has a vowel)
    if (i === w.length - 1 && w[i] === 'e' && phones.some(isVowelPhone)) {
      i += 1;
      continue;
    }

    // Multi-letter patterns
    let matched = false;
    for (const [pat, out] of HEURISTIC_RULES) {
      if (w.startsWith(pat, i)) {
        phones.push(...out);
        i += pat.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // Double consonants
    const ch = w[i];
    const next = w[i + 1] ?? '';
    if (ch === next && !'aeiou'.includes(ch)) {
      i += 1;
    }

    // Magic-E lookahead: single vowel + single consonant + final e
    const isMagicE =
      i + 2 === w.length - 1 &&
      'aeiou'.includes(ch) &&
      !'aeiou'.includes(w[i + 1]) &&
      w[i + 2] === 'e';

    if (isMagicE) {
      const longMap: Record<string, string[]> = {
        a: ['EY1'],
        e: ['IY1'],
        i: ['AY1'],
        o: ['OW1'],
        u: ['Y', 'UW1'],
      };
      phones.push(...longMap[ch]);
      i += 1;
      continue;
    }

    switch (ch) {
      case 'a': phones.push('AE0'); break;
      case 'e': phones.push('EH0'); break;
      case 'i': phones.push('IH0'); break;
      case 'o': phones.push('AA0'); break;
      case 'u': phones.push('AH0'); break;
      case 'y':
        if (i === 0) phones.push('Y');
        else if (i === w.length - 1) phones.push('IY0');
        else phones.push('IH0');
        break;
      case 'b': phones.push('B'); break;
      case 'c': phones.push('eiy'.includes(next) ? 'S' : 'K'); break;
      case 'd': phones.push('D'); break;
      case 'f': phones.push('F'); break;
      case 'g': phones.push('eiy'.includes(next) ? 'JH' : 'G'); break;
      case 'h': phones.push('HH'); break;
      case 'j': phones.push('JH'); break;
      case 'k': phones.push('K'); break;
      case 'l': phones.push('L'); break;
      case 'm': phones.push('M'); break;
      case 'n': phones.push('N'); break;
      case 'p': phones.push('P'); break;
      case 'q': phones.push('K'); break;
      case 'r': phones.push('R'); break;
      case 's': phones.push('S'); break;
      case 't': phones.push('T'); break;
      case 'v': phones.push('V'); break;
      case 'w': phones.push('W'); break;
      case 'x': phones.push('K', 'S'); break;
      case 'z': phones.push('Z'); break;
      default: break;
    }
    i += 1;
  }

  // Ensure at least one vowel exists (e.g. vowel-less oddities like "zyzzx")
  if (!phones.some(isVowelPhone)) {
    if (phones.length === 0) {
      phones.push('AH1');
    } else {
      phones.splice(Math.min(1, phones.length), 0, 'IH1');
    }
  }

  // Ensure primary stress (1) is assigned to a vowel
  if (!phones.some((p) => getStress(p) === 1)) {
    const vowelIndices: number[] = [];
    for (let idx = 0; idx < phones.length; idx += 1) {
      if (isVowelPhone(phones[idx])) vowelIndices.push(idx);
    }
    const targetIdx =
      vowelIndices.length >= 2 && (w.endsWith('tion') || w.endsWith('sion') || w.endsWith('ic') || w.endsWith('tious') || w.endsWith('cious'))
        ? vowelIndices[vowelIndices.length - 2]
        : vowelIndices[0];
    if (targetIdx !== undefined) {
      phones[targetIdx] = `${stripStress(phones[targetIdx])}1`;
    }
  }

  return phones;
}

// ---------------------------------------------------------------------------
// Viterbi Grapheme-to-Phoneme Aligner
// ---------------------------------------------------------------------------

type RuleMetaKind =
  | 'affix'
  | 'digraph_special'
  | 'vowel_team'
  | 'r_controlled'
  | 'silent'
  | 'consonant'
  | 'vowel'
  | 'irregular';

interface G2PRule {
  g: string;
  p: readonly string[];
  cost: number;
  meta: RuleMetaKind;
  ruleLabel?: string;
  /** Optional positional / contextual predicate over (lowerWord, startIdx, endIdx). */
  cond?: (w: string, start: number, end: number) => boolean;
}

const isAtStart = (_w: string, start: number) => start === 0;
const isAtEnd = (w: string, _start: number, end: number) => end === w.length;
const isNearEnd = (w: string, _start: number, end: number) =>
  end === w.length ||
  w.slice(end) === 's' ||
  w.slice(end) === 'es' ||
  w.slice(end) === 'd' ||
  w.slice(end) === 'ed' ||
  w.slice(end) === 'ly' ||
  w.slice(end) === 'ness';
const isBeforeVowel = (w: string, _start: number, end: number) =>
  end < w.length && 'aeiouy'.includes(w[end]);
const isBeforeEIY = (w: string, _start: number, end: number) =>
  end < w.length && 'eiy'.includes(w[end]);
const isBeforeN = (w: string, _start: number, end: number) => w[end] === 'n';
const isBeforeM = (w: string, _start: number, end: number) => w[end] === 'm';
const isBeforeR = (w: string, _start: number, end: number) => w[end] === 'r';
const isBeforeT = (w: string, _start: number, end: number) => w[end] === 't';
const isBeforeSNT = (w: string, _start: number, end: number) =>
  end < w.length && 'snt'.includes(w[end]);
const isAfterR = (w: string, start: number) => start > 0 && w[start - 1] === 'r';
const isAfterG = (w: string, start: number) => start > 0 && w[start - 1] === 'g';
const isAfterM = (w: string, start: number) => start > 0 && w[start - 1] === 'm';
const isAfterS = (w: string, start: number) => start > 0 && w[start - 1] === 's';
const isConsonantBefore = (w: string, start: number) =>
  start > 0 && !'aeiou'.includes(w[start - 1]);

const G2P_RULES: readonly G2PRule[] = [
  // ---- High-frequency affixes ----
  { g: 'tious', p: ['SH', 'AH', 'S'], cost: 0.45, meta: 'affix', ruleLabel: '-tious → /ʃəs/', cond: isNearEnd },
  { g: 'tious', p: ['SH', 'IH', 'S'], cost: 0.5, meta: 'affix', ruleLabel: '-tious → /ʃəs/', cond: isNearEnd },
  { g: 'cious', p: ['SH', 'AH', 'S'], cost: 0.45, meta: 'affix', ruleLabel: '-cious → /ʃəs/', cond: isNearEnd },
  { g: 'cious', p: ['SH', 'IH', 'S'], cost: 0.5, meta: 'affix', ruleLabel: '-cious → /ʃəs/', cond: isNearEnd },
  { g: 'tion', p: ['SH', 'AH', 'N'], cost: 0.45, meta: 'affix', ruleLabel: '-tion → /ʃən/' },
  { g: 'tion', p: ['SH', 'IH', 'N'], cost: 0.5, meta: 'affix', ruleLabel: '-tion → /ʃən/' },
  { g: 'tion', p: ['CH', 'AH', 'N'], cost: 0.55, meta: 'affix', ruleLabel: '-tion → /tʃən/' },
  { g: 'sion', p: ['ZH', 'AH', 'N'], cost: 0.45, meta: 'affix', ruleLabel: '-sion → /ʒən/' },
  { g: 'sion', p: ['SH', 'AH', 'N'], cost: 0.45, meta: 'affix', ruleLabel: '-sion → /ʃən/' },
  { g: 'ture', p: ['CH', 'ER'], cost: 0.45, meta: 'affix', ruleLabel: '-ture → /tʃər/' },
  { g: 'cial', p: ['SH', 'AH', 'L'], cost: 0.5, meta: 'affix', ruleLabel: '-cial → /ʃəl/' },
  { g: 'tial', p: ['SH', 'AH', 'L'], cost: 0.5, meta: 'affix', ruleLabel: '-tial → /ʃəl/' },
  { g: 'cious', p: ['SH', 'AH', 'S'], cost: 0.7, meta: 'affix', ruleLabel: '-cious → /ʃəs/' },
  { g: 'tious', p: ['SH', 'AH', 'S'], cost: 0.7, meta: 'affix', ruleLabel: '-tious → /ʃəs/' },
  { g: 'ous', p: ['AH', 'S'], cost: 0.85, meta: 'affix', ruleLabel: '-ous → /əs/', cond: isNearEnd },
  { g: 'ous', p: ['IH', 'S'], cost: 0.9, meta: 'affix', ruleLabel: '-ous → /əs/', cond: isNearEnd },
  { g: 'le', p: ['AH', 'L'], cost: 0.75, meta: 'vowel', cond: (w, s, e) => isAtEnd(w, s, e) && isConsonantBefore(w, s) },
  { g: 're', p: ['ER'], cost: 0.85, meta: 'r_controlled', cond: (w, s, e) => isAtEnd(w, s, e) && isConsonantBefore(w, s) },
  { g: 'ed', p: ['T'], cost: 0.65, meta: 'consonant', cond: (w, s, e) => isAtEnd(w, s, e) && s >= 2 },
  { g: 'ed', p: ['D'], cost: 0.65, meta: 'consonant', cond: (w, s, e) => isAtEnd(w, s, e) && s >= 2 },

  // ---- Irregular / multi-letter vowel + gh / French combos ----
  { g: 'eigh', p: ['EY'], cost: 0.65, meta: 'vowel_team', ruleLabel: 'eigh → /eɪ/' },
  { g: 'eigh', p: ['AY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'eigh → /aɪ/' },
  { g: 'ough', p: ['UW'], cost: 0.65, meta: 'irregular', ruleLabel: 'ough → /uː/' },
  { g: 'ough', p: ['OW'], cost: 0.65, meta: 'irregular', ruleLabel: 'ough → /oʊ/' },
  { g: 'ough', p: ['AO'], cost: 0.65, meta: 'irregular', ruleLabel: 'ough → /ɔː/' },
  { g: 'ough', p: ['AW'], cost: 0.65, meta: 'irregular', ruleLabel: 'ough → /aʊ/' },
  { g: 'ough', p: ['AH'], cost: 0.75, meta: 'irregular', ruleLabel: 'ough → /ə/' },
  { g: 'augh', p: ['AO'], cost: 0.65, meta: 'irregular', ruleLabel: 'augh → /ɔː/' },
  { g: 'igh', p: ['AY'], cost: 0.6, meta: 'vowel_team', ruleLabel: 'igh → /aɪ/' },
  { g: 'eau', p: ['OW'], cost: 0.45, meta: 'irregular', ruleLabel: 'eau → /oʊ/' },
  { g: 'eau', p: ['Y', 'UW'], cost: 0.45, meta: 'irregular', ruleLabel: 'eau → /juː/' },
  { g: 'eau', p: ['AA'], cost: 0.45, meta: 'irregular', ruleLabel: 'eau → /ɑː/' },
  { g: 'eau', p: ['UW'], cost: 0.55, meta: 'irregular', ruleLabel: 'eau → /uː/' },
  { g: 'eue', p: ['Y', 'UW'], cost: 0.7, meta: 'irregular', ruleLabel: 'eue → /juː/' },
  { g: 'oei', p: ['IY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'oei → /iː/' },
  { g: 'oeu', p: ['ER'], cost: 0.75, meta: 'irregular' },
  { g: 'olo', p: ['ER'], cost: 0.65, meta: 'irregular', ruleLabel: 'olo → /ɜːr/', cond: (w) => w.startsWith('colonel') },
  { g: 'ieu', p: ['UW'], cost: 0.75, meta: 'irregular' },
  { g: 'ieu', p: ['Y', 'UW'], cost: 0.75, meta: 'irregular' },

  // ---- Multi-letter consonant digraphs & trigraphs ----
  { g: 'tch', p: ['CH'], cost: 0.65, meta: 'consonant' },
  { g: 'dge', p: ['JH'], cost: 0.65, meta: 'consonant' },
  { g: 'cqu', p: ['K', 'W'], cost: 0.65, meta: 'digraph_special', ruleLabel: 'cqu → /kw/' },
  { g: 'sch', p: ['SH'], cost: 0.75, meta: 'digraph_special', ruleLabel: 'sch → /ʃ/' },
  { g: 'sch', p: ['S', 'K'], cost: 0.75, meta: 'consonant' },
  { g: 'ph', p: ['F'], cost: 0.6, meta: 'digraph_special', ruleLabel: 'ph → /f/' },
  { g: 'ch', p: ['CH'], cost: 0.75, meta: 'consonant' },
  { g: 'ch', p: ['K'], cost: 0.75, meta: 'digraph_special', ruleLabel: 'ch → /k/' },
  { g: 'ch', p: ['SH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'ch → /ʃ/' },
  { g: 'sh', p: ['SH'], cost: 0.65, meta: 'consonant' },
  { g: 'th', p: ['TH'], cost: 0.65, meta: 'consonant' },
  { g: 'th', p: ['DH'], cost: 0.65, meta: 'consonant' },
  { g: 'wh', p: ['W'], cost: 0.7, meta: 'consonant' },
  { g: 'wh', p: ['HH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'wh → /h/' },
  { g: 'ck', p: ['K'], cost: 0.65, meta: 'consonant' },
  { g: 'ng', p: ['NG'], cost: 0.65, meta: 'consonant' },
  { g: 'ng', p: ['NG', 'G'], cost: 0.85, meta: 'consonant' },
  { g: 'qu', p: ['K', 'W'], cost: 0.65, meta: 'consonant' },
  { g: 'qu', p: ['K'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'qu → /k/' },
  { g: 'gh', p: ['F'], cost: 0.7, meta: 'digraph_special', ruleLabel: 'gh → /f/' },
  { g: 'gh', p: ['G'], cost: 0.85, meta: 'consonant' },
  { g: 'gh', p: [], cost: 0.95, meta: 'silent', ruleLabel: '静音 gh' },
  { g: 'sc', p: ['SH'], cost: 0.7, meta: 'digraph_special', ruleLabel: 'sc → /ʃ/' },
  { g: 'sc', p: ['S'], cost: 0.75, meta: 'digraph_special', ruleLabel: 'sc → /s/', cond: isBeforeEIY },
  { g: 'ti', p: ['SH'], cost: 0.75, meta: 'digraph_special', ruleLabel: 'ti → /ʃ/', cond: isBeforeVowel },
  { g: 'ci', p: ['SH'], cost: 0.75, meta: 'digraph_special', ruleLabel: 'ci → /ʃ/', cond: isBeforeVowel },
  { g: 'si', p: ['SH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'si → /ʃ/', cond: isBeforeVowel },
  { g: 'si', p: ['ZH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'si → /ʒ/', cond: isBeforeVowel },
  { g: 'di', p: ['JH'], cost: 0.95, meta: 'consonant', cond: isBeforeVowel },
  { g: 'ce', p: ['SH'], cost: 0.85, meta: 'digraph_special', ruleLabel: 'ce → /ʃ/', cond: isBeforeVowel },
  { g: 'ge', p: ['ZH'], cost: 0.7, meta: 'digraph_special', ruleLabel: 'ge → /ʒ/', cond: isBeforeVowel },
  { g: 'ge', p: ['JH'], cost: 0.8, meta: 'consonant', cond: isBeforeVowel },
  { g: 'que', p: ['K'], cost: 0.75, meta: 'digraph_special', ruleLabel: '-que → /k/', cond: isAtEnd },
  { g: 'gue', p: ['G'], cost: 0.8, meta: 'digraph_special', ruleLabel: '-gue → /g/', cond: isAtEnd },

  // ---- Double consonants (geminates — NOT silent letters!) ----
  { g: 'bb', p: ['B'], cost: 0.7, meta: 'consonant' },
  { g: 'cc', p: ['K'], cost: 0.75, meta: 'consonant' },
  { g: 'cc', p: ['K', 'S'], cost: 0.75, meta: 'consonant', cond: isBeforeEIY },
  { g: 'dd', p: ['D'], cost: 0.7, meta: 'consonant' },
  { g: 'ff', p: ['F'], cost: 0.7, meta: 'consonant' },
  { g: 'gg', p: ['G'], cost: 0.7, meta: 'consonant' },
  { g: 'gg', p: ['JH'], cost: 0.85, meta: 'consonant' },
  { g: 'll', p: ['L'], cost: 0.7, meta: 'consonant' },
  { g: 'mm', p: ['M'], cost: 0.7, meta: 'consonant' },
  { g: 'nn', p: ['N'], cost: 0.7, meta: 'consonant' },
  { g: 'pp', p: ['P'], cost: 0.7, meta: 'consonant' },
  { g: 'rr', p: ['R'], cost: 0.7, meta: 'consonant' },
  { g: 'ss', p: ['S'], cost: 0.7, meta: 'consonant' },
  { g: 'ss', p: ['SH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'ss → /ʃ/' },
  { g: 'ss', p: ['Z'], cost: 0.85, meta: 'consonant' },
  { g: 'tt', p: ['T'], cost: 0.7, meta: 'consonant' },
  { g: 'vv', p: ['V'], cost: 0.7, meta: 'consonant' },
  { g: 'zz', p: ['Z'], cost: 0.7, meta: 'consonant' },
  { g: 'zz', p: ['T', 'S'], cost: 0.9, meta: 'consonant' },

  // ---- R-controlled vowels ----
  { g: 'eur', p: ['ER'], cost: 0.65, meta: 'r_controlled', ruleLabel: 'eur → /ɜːr/' },
  { g: 'our', p: ['ER'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'our → /ər/' },
  { g: 'our', p: ['AO', 'R'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'our → /ɔːr/' },
  { g: 'our', p: ['UH', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'our → /ʊr/' },
  { g: 'our', p: ['AW', 'ER'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'our → /aʊər/' },
  { g: 'ear', p: ['ER'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'ear → /ɜːr/' },
  { g: 'ear', p: ['IH', 'R'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'ear → /ɪr/' },
  { g: 'ear', p: ['EH', 'R'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'ear → /ɛr/' },
  { g: 'ear', p: ['AA', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ear → /ɑːr/' },
  { g: 'air', p: ['EH', 'R'], cost: 0.65, meta: 'r_controlled', ruleLabel: 'air → /ɛr/' },
  { g: 'eer', p: ['IH', 'R'], cost: 0.65, meta: 'r_controlled', ruleLabel: 'eer → /ɪr/' },
  { g: 'oar', p: ['AO', 'R'], cost: 0.65, meta: 'r_controlled', ruleLabel: 'oar → /ɔːr/' },
  { g: 'oor', p: ['AO', 'R'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'oor → /ɔːr/' },
  { g: 'oor', p: ['UH', 'R'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'oor → /ʊr/' },
  { g: 'are', p: ['EH', 'R'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'are → /ɛr/', cond: isNearEnd },
  { g: 'ore', p: ['AO', 'R'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'ore → /ɔːr/', cond: isNearEnd },
  { g: 'ere', p: ['IH', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ere → /ɪr/', cond: isNearEnd },
  { g: 'ere', p: ['EH', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ere → /ɛr/', cond: isNearEnd },
  { g: 'ire', p: ['AY', 'ER'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ire → /aɪər/' },
  { g: 'ure', p: ['Y', 'UH', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ure → /jʊr/', cond: (w, _s, e) => !isBeforeVowel(w, _s, e) },
  { g: 'ure', p: ['UH', 'R'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ure → /ʊr/', cond: (w, _s, e) => !isBeforeVowel(w, _s, e) },
  { g: 'ure', p: ['ER'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'ure → /ər/', cond: isNearEnd },
  { g: 'ar', p: ['AA', 'R'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'ar → /ɑːr/' },
  { g: 'ar', p: ['ER'], cost: 0.78, meta: 'r_controlled', ruleLabel: 'ar → /ər/' },
  { g: 'ar', p: ['AO', 'R'], cost: 0.8, meta: 'r_controlled', ruleLabel: 'ar → /ɔːr/' },
  { g: 'ar', p: ['EH', 'R'], cost: 0.82, meta: 'r_controlled', ruleLabel: 'ar → /ɛr/' },
  { g: 'er', p: ['ER'], cost: 0.7, meta: 'r_controlled', ruleLabel: 'er → /ɜːr/' },
  { g: 'er', p: ['EH', 'R'], cost: 0.85, meta: 'r_controlled' },
  { g: 'er', p: ['IH', 'R'], cost: 0.85, meta: 'r_controlled' },
  { g: 'ir', p: ['ER'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'ir → /ɜːr/' },
  { g: 'ir', p: ['IH', 'R'], cost: 0.85, meta: 'r_controlled' },
  { g: 'or', p: ['AO', 'R'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'or → /ɔːr/' },
  { g: 'or', p: ['ER'], cost: 0.75, meta: 'r_controlled', ruleLabel: 'or → /ɜːr/' },
  { g: 'ur', p: ['ER'], cost: 0.72, meta: 'r_controlled', ruleLabel: 'ur → /ɜːr/' },
  { g: 'ur', p: ['UH', 'R'], cost: 0.8, meta: 'r_controlled' },
  { g: 'ur', p: ['Y', 'UH', 'R'], cost: 0.8, meta: 'r_controlled' },
  { g: 'yr', p: ['ER'], cost: 0.78, meta: 'r_controlled', ruleLabel: 'yr → /ər/' },

  // ---- Vowel teams & Diphthongs ----
  { g: 'ee', p: ['IY'], cost: 0.65, meta: 'vowel_team', ruleLabel: 'ee → /iː/' },
  { g: 'ee', p: ['IH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ea', p: ['IY'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ea → /iː/' },
  { g: 'ea', p: ['EH'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ea → /ɛ/' },
  { g: 'ea', p: ['EY'], cost: 0.75, meta: 'vowel_team', ruleLabel: 'ea → /eɪ/' },
  { g: 'ea', p: ['IY', 'AH'], cost: 0.9, meta: 'vowel_team' },
  { g: 'ai', p: ['EY'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ai → /eɪ/' },
  { g: 'ai', p: ['EH'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ai', p: ['AH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ai', p: ['IH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ai', p: ['AY'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ay', p: ['EY'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ay → /eɪ/' },
  { g: 'ay', p: ['IY'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ay', p: ['EH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ae', p: ['EH'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ae → /ɛ/' },
  { g: 'ae', p: ['IY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ae → /iː/' },
  { g: 'ae', p: ['EY'], cost: 0.75, meta: 'vowel_team', ruleLabel: 'ae → /eɪ/' },
  { g: 'ae', p: ['AE'], cost: 0.8, meta: 'vowel_team' },
  { g: 'oe', p: ['OW'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'oe → /oʊ/' },
  { g: 'oe', p: ['UW'], cost: 0.78, meta: 'vowel_team' },
  { g: 'oe', p: ['IY'], cost: 0.78, meta: 'vowel_team' },
  { g: 'oe', p: ['EH'], cost: 0.82, meta: 'vowel_team' },
  { g: 'oe', p: ['AH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'oa', p: ['OW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'oa → /oʊ/' },
  { g: 'oa', p: ['AO'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ow', p: ['OW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ow → /oʊ/' },
  { g: 'ow', p: ['AW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ow → /aʊ/' },
  { g: 'oo', p: ['UW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'oo → /uː/' },
  { g: 'oo', p: ['UH'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'oo → /ʊ/' },
  { g: 'oo', p: ['AH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ou', p: ['AW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'ou → /aʊ/' },
  { g: 'ou', p: ['AH'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ou → /ʌ/' },
  { g: 'ou', p: ['UW'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ou → /uː/' },
  { g: 'ou', p: ['OW'], cost: 0.75, meta: 'vowel_team', ruleLabel: 'ou → /oʊ/' },
  { g: 'ou', p: ['AO'], cost: 0.75, meta: 'vowel_team', ruleLabel: 'ou → /ɔː/' },
  { g: 'ou', p: ['AA'], cost: 0.78, meta: 'vowel_team' },
  { g: 'ou', p: ['UH'], cost: 0.78, meta: 'vowel_team' },
  { g: 'oi', p: ['OY'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'oi → /ɔɪ/' },
  { g: 'oi', p: ['W', 'AA'], cost: 0.72, meta: 'irregular', ruleLabel: 'oi → /wɑː/' },
  { g: 'oi', p: ['W', 'AY'], cost: 0.72, meta: 'irregular', ruleLabel: 'oi → /waɪ/' },
  { g: 'oi', p: ['AH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'oy', p: ['OY'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'oy → /ɔɪ/' },
  { g: 'au', p: ['AO'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'au → /ɔː/' },
  { g: 'au', p: ['AA'], cost: 0.72, meta: 'vowel_team' },
  { g: 'au', p: ['AE'], cost: 0.8, meta: 'vowel_team' },
  { g: 'au', p: ['OW'], cost: 0.82, meta: 'vowel_team' },
  { g: 'au', p: ['AH'], cost: 0.88, meta: 'vowel_team' },
  { g: 'aw', p: ['AO'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'aw → /ɔː/' },
  { g: 'aw', p: ['AA'], cost: 0.78, meta: 'vowel_team' },
  { g: 'ei', p: ['IY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ei → /iː/' },
  { g: 'ei', p: ['EY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ei → /eɪ/' },
  { g: 'ei', p: ['AY'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ei → /aɪ/' },
  { g: 'ei', p: ['EH'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ei', p: ['IH'], cost: 0.82, meta: 'vowel_team' },
  { g: 'ei', p: ['AH'], cost: 0.88, meta: 'vowel_team' },
  { g: 'ey', p: ['IY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ey → /iː/' },
  { g: 'ey', p: ['EY'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ey → /eɪ/' },
  { g: 'ey', p: ['AY'], cost: 0.78, meta: 'vowel_team' },
  { g: 'ey', p: ['IH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ie', p: ['IY'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ie → /iː/' },
  { g: 'ie', p: ['AY'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ie → /aɪ/' },
  { g: 'ie', p: ['IH'], cost: 0.82, meta: 'vowel_team' },
  { g: 'ie', p: ['EH'], cost: 0.82, meta: 'vowel_team' },
  { g: 'ie', p: ['AH'], cost: 0.88, meta: 'vowel_team' },
  { g: 'eu', p: ['Y', 'UW'], cost: 0.68, meta: 'vowel_team', ruleLabel: 'eu → /juː/' },
  { g: 'eu', p: ['UW'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'eu → /uː/' },
  { g: 'eu', p: ['UH'], cost: 0.78, meta: 'vowel_team' },
  { g: 'eu', p: ['OY'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ew', p: ['UW'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ew → /uː/' },
  { g: 'ew', p: ['Y', 'UW'], cost: 0.7, meta: 'vowel_team', ruleLabel: 'ew → /juː/' },
  { g: 'ew', p: ['OW'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ue', p: ['UW'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ue → /uː/' },
  { g: 'ue', p: ['Y', 'UW'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ue → /juː/' },
  { g: 'ue', p: ['EH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ui', p: ['UW'], cost: 0.72, meta: 'vowel_team', ruleLabel: 'ui → /uː/' },
  { g: 'ui', p: ['IH'], cost: 0.78, meta: 'vowel_team' },
  { g: 'ui', p: ['W', 'IH'], cost: 0.78, meta: 'vowel_team' },
  { g: 'ui', p: ['AY'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ui', p: ['W', 'IY'], cost: 0.8, meta: 'vowel_team' },
  { g: 'ua', p: ['W', 'AH'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ua', p: ['W', 'AA'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ua', p: ['W', 'EY'], cost: 0.85, meta: 'vowel_team' },
  { g: 'ua', p: ['AA'], cost: 0.9, meta: 'vowel_team' },
  { g: 'uy', p: ['AY'], cost: 0.78, meta: 'vowel_team' },

  // ---- High-confidence contextual silent letters ----
  { g: 'k', p: [], cost: 0.65, meta: 'silent', ruleLabel: '静音 k', cond: (w, s, e) => isBeforeN(w, s, e) && (s === 0 || w.slice(s - 2, s) === 'ac' || w.slice(s - 2, s) === 'un') },
  { g: 'w', p: [], cost: 0.68, meta: 'silent', ruleLabel: '静音 w', cond: (w, s, e) => isBeforeR(w, s, e) || w === 'two' || w === 'sword' || w.startsWith('answer') || w.startsWith('who') },
  { g: 'p', p: [], cost: 0.68, meta: 'silent', ruleLabel: '静音 p', cond: (w, s, e) => (s === 0 && isBeforeSNT(w, s, e)) || (isBeforeT(w, s, e) && w.includes('ceipt')) || w.includes('corps') || w.includes('coup') || w.includes('subpoena') },
  { g: 'b', p: [], cost: 0.68, meta: 'silent', ruleLabel: '静音 b', cond: (w, s, e) => isBeforeT(w, s, e) || (isAfterM(w, s) && (e === w.length || !'aeiou'.includes(w[e]) || w.slice(e) === 'er' || w.slice(e) === 'ing' || w.slice(e) === 'ed')) },
  { g: 'g', p: [], cost: 0.68, meta: 'silent', ruleLabel: '静音 g', cond: (w, s, e) => isBeforeM(w, s, e) || isBeforeN(w, s, e) },
  { g: 'm', p: [], cost: 0.68, meta: 'silent', ruleLabel: '静音 m', cond: (w, s, e) => s === 0 && isBeforeN(w, s, e) },
  { g: 'n', p: [], cost: 0.72, meta: 'silent', ruleLabel: '静音 n', cond: (w, s, e) => isAfterM(w, s) && e === w.length },
  { g: 'h', p: [], cost: 0.72, meta: 'silent', ruleLabel: '静音 h', cond: (w, s) => s === 0 || isAfterR(w, s) || isAfterG(w, s) || (s > 0 && w[s - 1] === 'x') || (s > 0 && w[s - 1] === 'k') || (s > 0 && w[s - 1] === 'w') || (s > 0 && w[s - 1] === 'c') },
  { g: 's', p: [], cost: 0.75, meta: 'silent', ruleLabel: '静音 s', cond: (w, s, e) => (e < w.length && w[e] === 'l' && s <= 2) || e === w.length },
  { g: 't', p: [], cost: 0.75, meta: 'silent', ruleLabel: '静音 t', cond: (w, s, e) => isAfterS(w, s) || w.startsWith('often') || e === w.length },
  { g: 'l', p: [], cost: 0.78, meta: 'silent', ruleLabel: '静音 l', cond: (w, _s, e) => e < w.length && 'kmfdv'.includes(w[e]) },
  { g: 'u', p: [], cost: 0.85, meta: 'silent', ruleLabel: '静音 u', cond: (w, s, e) => isAfterG(w, s) && isBeforeVowel(w, s, e) },
  { g: 'e', p: [], cost: 0.72, meta: 'silent', ruleLabel: '静音 e', cond: (w, s, e) => e === w.length && s >= 2 },
  { g: 'e', p: [], cost: 0.95, meta: 'silent', ruleLabel: '静音 e', cond: (w, s, e) => s >= 1 && (w[s - 1] === 'g' || w[s - 1] === 'c') && isBeforeVowel(w, s, e) },
  { g: 'c', p: [], cost: 0.85, meta: 'silent', ruleLabel: '静音 c', cond: (w, s, e) => isAfterS(w, s) || isBeforeT(w, s, e) },
  { g: 'd', p: [], cost: 0.9, meta: 'silent', ruleLabel: '静音 d', cond: (w, _s, e) => e < w.length && 'ngw'.includes(w[e]) },
  { g: 'z', p: [], cost: 0.9, meta: 'silent', ruleLabel: '静音 z', cond: (w) => w.includes('rendezvous') },
  { g: "'", p: [], cost: 0.1, meta: 'consonant' },

  // ---- Single consonants ----
  { g: 'b', p: ['B'], cost: 0.5, meta: 'consonant' },
  { g: 'c', p: ['K'], cost: 0.5, meta: 'consonant' },
  { g: 'c', p: ['S'], cost: 0.55, meta: 'consonant' },
  { g: 'c', p: ['SH'], cost: 0.85, meta: 'digraph_special', ruleLabel: 'c → /ʃ/' },
  { g: 'c', p: ['CH'], cost: 0.9, meta: 'consonant' },
  { g: 'd', p: ['D'], cost: 0.5, meta: 'consonant' },
  { g: 'd', p: ['JH'], cost: 0.85, meta: 'consonant' },
  { g: 'd', p: ['T'], cost: 0.85, meta: 'consonant' },
  { g: 'f', p: ['F'], cost: 0.5, meta: 'consonant' },
  { g: 'f', p: ['V'], cost: 0.85, meta: 'consonant' },
  { g: 'g', p: ['G'], cost: 0.5, meta: 'consonant' },
  { g: 'g', p: ['JH'], cost: 0.58, meta: 'consonant' },
  { g: 'g', p: ['ZH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 'g → /ʒ/' },
  { g: 'h', p: ['HH'], cost: 0.5, meta: 'consonant' },
  { g: 'j', p: ['JH'], cost: 0.5, meta: 'consonant' },
  { g: 'j', p: ['Y'], cost: 0.85, meta: 'consonant' },
  { g: 'j', p: ['ZH'], cost: 0.85, meta: 'consonant' },
  { g: 'k', p: ['K'], cost: 0.5, meta: 'consonant' },
  { g: 'l', p: ['L'], cost: 0.5, meta: 'consonant' },
  { g: 'l', p: ['AH', 'L'], cost: 1.05, meta: 'consonant', cond: isConsonantBefore },
  { g: 'm', p: ['M'], cost: 0.5, meta: 'consonant' },
  { g: 'm', p: ['AH', 'M'], cost: 0.95, meta: 'consonant', cond: (w, s, e) => isAtEnd(w, s, e) && isConsonantBefore(w, s) },
  { g: 'n', p: ['N'], cost: 0.5, meta: 'consonant' },
  { g: 'n', p: ['NG'], cost: 0.65, meta: 'consonant' },
  { g: 'n', p: ['AH', 'N'], cost: 1.1, meta: 'consonant', cond: isConsonantBefore },
  { g: 'p', p: ['P'], cost: 0.5, meta: 'consonant' },
  { g: 'q', p: ['K'], cost: 0.55, meta: 'consonant' },
  { g: 'r', p: ['R'], cost: 0.5, meta: 'consonant' },
  { g: 'r', p: ['ER'], cost: 0.95, meta: 'r_controlled' },
  { g: 's', p: ['S'], cost: 0.5, meta: 'consonant' },
  { g: 's', p: ['Z'], cost: 0.55, meta: 'consonant' },
  { g: 's', p: ['SH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 's → /ʃ/' },
  { g: 's', p: ['ZH'], cost: 0.8, meta: 'digraph_special', ruleLabel: 's → /ʒ/' },
  { g: 't', p: ['T'], cost: 0.5, meta: 'consonant' },
  { g: 't', p: ['CH'], cost: 0.8, meta: 'consonant' },
  { g: 't', p: ['SH'], cost: 0.85, meta: 'digraph_special', ruleLabel: 't → /ʃ/' },
  { g: 'v', p: ['V'], cost: 0.5, meta: 'consonant' },
  { g: 'w', p: ['W'], cost: 0.5, meta: 'consonant' },
  { g: 'w', p: ['V'], cost: 0.85, meta: 'consonant' },
  { g: 'x', p: ['K', 'S'], cost: 0.55, meta: 'consonant' },
  { g: 'x', p: ['G', 'Z'], cost: 0.6, meta: 'consonant' },
  { g: 'x', p: ['Z'], cost: 0.7, meta: 'consonant', cond: isAtStart },
  { g: 'x', p: ['K', 'SH'], cost: 0.8, meta: 'consonant' },
  { g: 'z', p: ['Z'], cost: 0.5, meta: 'consonant' },
  { g: 'z', p: ['S'], cost: 0.8, meta: 'consonant' },
  { g: 'z', p: ['ZH'], cost: 0.85, meta: 'consonant' },
  { g: 'z', p: ['T', 'S'], cost: 0.9, meta: 'consonant' },

  // ---- Single vowels ----
  { g: 'a', p: ['AE'], cost: 0.52, meta: 'vowel' },
  { g: 'a', p: ['EY'], cost: 0.55, meta: 'vowel' },
  { g: 'a', p: ['AH'], cost: 0.55, meta: 'vowel' },
  { g: 'a', p: ['AA'], cost: 0.58, meta: 'vowel' },
  { g: 'a', p: ['AO'], cost: 0.6, meta: 'vowel' },
  { g: 'a', p: ['EH'], cost: 0.68, meta: 'vowel' },
  { g: 'a', p: ['IH'], cost: 0.72, meta: 'vowel' },
  { g: 'a', p: ['ER'], cost: 0.95, meta: 'vowel' },

  { g: 'e', p: ['EH'], cost: 0.52, meta: 'vowel' },
  { g: 'e', p: ['IY'], cost: 0.55, meta: 'vowel' },
  { g: 'e', p: ['AH'], cost: 0.55, meta: 'vowel' },
  { g: 'e', p: ['IH'], cost: 0.58, meta: 'vowel' },
  { g: 'e', p: ['EY'], cost: 0.72, meta: 'vowel' },
  { g: 'e', p: ['AA'], cost: 0.82, meta: 'vowel' },
  { g: 'e', p: ['ER'], cost: 0.85, meta: 'vowel' },

  { g: 'i', p: ['IH'], cost: 0.52, meta: 'vowel' },
  { g: 'i', p: ['AY'], cost: 0.55, meta: 'vowel' },
  { g: 'i', p: ['IY'], cost: 0.58, meta: 'vowel' },
  { g: 'i', p: ['AH'], cost: 0.62, meta: 'vowel' },
  { g: 'i', p: ['Y'], cost: 0.65, meta: 'consonant', cond: isBeforeVowel },
  { g: 'i', p: ['ER'], cost: 0.9, meta: 'vowel' },

  { g: 'o', p: ['AA'], cost: 0.52, meta: 'vowel' },
  { g: 'o', p: ['OW'], cost: 0.55, meta: 'vowel' },
  { g: 'o', p: ['AH'], cost: 0.55, meta: 'vowel' },
  { g: 'o', p: ['AO'], cost: 0.58, meta: 'vowel' },
  { g: 'o', p: ['UW'], cost: 0.72, meta: 'vowel' },
  { g: 'o', p: ['UH'], cost: 0.78, meta: 'vowel' },
  { g: 'o', p: ['IH'], cost: 0.88, meta: 'vowel' },
  { g: 'o', p: ['ER'], cost: 0.9, meta: 'vowel' },
  { g: 'o', p: ['W', 'AH'], cost: 0.85, meta: 'irregular', cond: (w, s) => s === 0 && w.startsWith('on') },

  { g: 'u', p: ['AH'], cost: 0.52, meta: 'vowel' },
  { g: 'u', p: ['UW'], cost: 0.58, meta: 'vowel' },
  { g: 'u', p: ['UH'], cost: 0.6, meta: 'vowel' },
  { g: 'u', p: ['Y', 'UW'], cost: 0.62, meta: 'vowel' },
  { g: 'u', p: ['Y', 'UH'], cost: 0.65, meta: 'vowel' },
  { g: 'u', p: ['Y', 'AH'], cost: 0.72, meta: 'vowel' },
  { g: 'u', p: ['W'], cost: 0.72, meta: 'consonant', cond: isBeforeVowel },
  { g: 'u', p: ['IH'], cost: 0.85, meta: 'vowel' },
  { g: 'u', p: ['EH'], cost: 0.88, meta: 'vowel' },
  { g: 'u', p: ['ER'], cost: 0.9, meta: 'vowel' },

  { g: 'y', p: ['IY'], cost: 0.55, meta: 'vowel' },
  { g: 'y', p: ['IH'], cost: 0.55, meta: 'vowel' },
  { g: 'y', p: ['AY'], cost: 0.58, meta: 'vowel' },
  { g: 'y', p: ['Y'], cost: 0.55, meta: 'consonant' },
  { g: 'y', p: ['AH'], cost: 0.75, meta: 'vowel' },
];

// Index rules by first letter for O(1) lookup inside DP
const RULES_BY_CHAR = new Map<string, G2PRule[]>();
for (const rule of G2P_RULES) {
  const ch = rule.g[0];
  let list = RULES_BY_CHAR.get(ch);
  if (!list) {
    list = [];
    RULES_BY_CHAR.set(ch, list);
  }
  list.push(rule);
}

interface AlignedSpan {
  start: number;
  end: number;
  grapheme: string;
  phoneStart: number;
  phoneEnd: number;
  arpabet: string[];
  meta: RuleMetaKind;
  ruleLabel?: string;
}

interface BackPtr {
  pi: number;
  pj: number;
  meta: RuleMetaKind;
  ruleLabel?: string;
}

function alignWordToPhones(originalWord: string, phones: readonly string[]): AlignedSpan[] {
  const lower = originalWord.toLowerCase();
  const L = lower.length;
  const P = phones.length;
  const basePhones = phones.map(stripStress);

  const INF = 1e9;
  const stride = P + 1;
  const dp = new Float64Array((L + 1) * stride);
  dp.fill(INF);
  const back: Array<BackPtr | null> = new Array((L + 1) * stride).fill(null);

  dp[0] = 0;

  const relax = (
    ni: number,
    nj: number,
    cost: number,
    pi: number,
    pj: number,
    meta: RuleMetaKind,
    ruleLabel?: string,
  ) => {
    const idx = ni * stride + nj;
    if (cost < dp[idx]) {
      dp[idx] = cost;
      back[idx] = { pi, pj, meta, ruleLabel };
    }
  };

  for (let i = 0; i < L; i += 1) {
    const rules = RULES_BY_CHAR.get(lower[i]);
    for (let j = 0; j <= P; j += 1) {
      const cur = dp[i * stride + j];
      if (cur >= INF) continue;

      // 1. Try curated G2P rules
      if (rules) {
        for (let r = 0; r < rules.length; r += 1) {
          const rule = rules[r];
          const di = rule.g.length;
          const dj = rule.p.length;
          if (i + di > L || j + dj > P) continue;
          if (!lower.startsWith(rule.g, i)) continue;
          if (rule.cond && !rule.cond(lower, i, i + di)) continue;
          let ok = true;
          for (let k = 0; k < dj; k += 1) {
            if (basePhones[j + k] !== rule.p[k]) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          relax(i + di, j + dj, cur + rule.cost, i, j, rule.meta, rule.ruleLabel);
        }
      }

      // 2. Generic safe fallbacks (higher cost so curated rules always win when valid)
      // 2a. Any 1 letter -> silent (0 phonemes)
      const isVowelChar = 'aeiouy'.includes(lower[i]);
      relax(
        i + 1,
        j,
        cur + (isVowelChar ? 2.8 : 3.2),
        i,
        j,
        'silent',
        `静音 ${lower[i]}`,
      );

      // 2b. Any 1 letter -> 1 phoneme
      if (j + 1 <= P) {
        const phoneIsVowel = isVowelPhone(phones[j]);
        const mismatchCost = isVowelChar === phoneIsVowel ? 2.4 : 4.6;
        relax(
          i + 1,
          j + 1,
          cur + mismatchCost,
          i,
          j,
          phoneIsVowel ? 'vowel' : 'consonant',
        );
      }

      // 2c. Any 1 letter -> 2 phonemes (e.g. unexpected palatalization/glide)
      if (j + 2 <= P) {
        relax(i + 1, j + 2, cur + 4.8, i, j, 'irregular');
      }

      // 2d. Any 1 letter -> 3 phonemes (last-resort guarantee when P > 2*L)
      if (j + 3 <= P) {
        relax(i + 1, j + 3, cur + 7.5, i, j, 'irregular');
      }

      // 2e. Any 2 letters -> 1 phoneme (rare foreign digraph fallback)
      if (i + 2 <= L && j + 1 <= P) {
        const phoneIsVowel = isVowelPhone(phones[j]);
        relax(i + 2, j + 1, cur + 3.9, i, j, phoneIsVowel ? 'vowel_team' : 'consonant');
      }
    }
  }

  // Reconstruct optimal alignment path
  const spans: AlignedSpan[] = [];
  let ci = L;
  let cj = P;
  while (ci > 0 || cj > 0) {
    const ptr = back[ci * stride + cj];
    if (!ptr) {
      // Defensive guard (unreachable with fallback transitions)
      spans.push({
        start: 0,
        end: ci,
        grapheme: originalWord.slice(0, ci),
        phoneStart: 0,
        phoneEnd: cj,
        arpabet: phones.slice(0, cj),
        meta: 'irregular',
      });
      break;
    }
    spans.push({
      start: ptr.pi,
      end: ci,
      grapheme: originalWord.slice(ptr.pi, ci),
      phoneStart: ptr.pj,
      phoneEnd: cj,
      arpabet: phones.slice(ptr.pj, cj),
      meta: ptr.meta,
      ruleLabel: ptr.ruleLabel,
    });
    ci = ptr.pi;
    cj = ptr.pj;
  }

  spans.reverse();
  return spans;
}

// ---------------------------------------------------------------------------
// Alignment-Aware Maximal Onset Principle (MOP) Syllabification
// ---------------------------------------------------------------------------

const VALID_ONSET_2 = new Set([
  'PL', 'PR', 'PY', 'BL', 'BR', 'BY', 'TR', 'TW', 'TY', 'DR', 'DW', 'DY',
  'KL', 'KR', 'KW', 'KY', 'GL', 'GR', 'GW', 'GY', 'FL', 'FR', 'FY', 'VY',
  'THR', 'THW', 'THY', 'SHR', 'SHW', 'SP', 'ST', 'SK', 'SM', 'SN', 'SL',
  'SW', 'SF', 'SY', 'HHY', 'HHW', 'MY', 'NY', 'LY',
]);

const VALID_ONSET_3 = new Set([
  'SPL', 'SPR', 'SPY', 'STR', 'SKL', 'SKR', 'SKW', 'SKY',
]);

const LAX_VOWELS = new Set(['AE', 'EH', 'IH', 'AA', 'AH', 'UH']);

function isValidOnset(cluster: readonly string[]): boolean {
  if (cluster.length === 0) return true;
  if (cluster.length === 1) return cluster[0] !== 'NG';
  if (cluster.length === 2) return VALID_ONSET_2.has(cluster[0] + cluster[1]);
  if (cluster.length === 3) return VALID_ONSET_3.has(cluster[0] + cluster[1] + cluster[2]);
  return false;
}

/**
 * Splits `phones` into syllable ranges `[start, end)` using Maximal Onset Principle,
 * respecting aligned chunk boundaries so multi-phoneme graphemes (`tion`, `ture`, `qu`, `x`, `le`)
 * are never torn across two syllables.
 */
function syllabifyPhones(
  phones: readonly string[],
  spans: readonly AlignedSpan[],
): Array<{ phoneStart: number; phoneEnd: number }> {
  const vowelIndices: number[] = [];
  for (let i = 0; i < phones.length; i += 1) {
    if (isVowelPhone(phones[i])) vowelIndices.push(i);
  }
  if (vowelIndices.length <= 1) {
    return [{ phoneStart: 0, phoneEnd: phones.length }];
  }

  // Build map: phoneIdx -> owning span
  const phoneOwner = new Array<AlignedSpan | null>(phones.length).fill(null);
  for (const span of spans) {
    for (let p = span.phoneStart; p < span.phoneEnd; p += 1) {
      phoneOwner[p] = span;
    }
  }

  const boundaries: number[] = [0];

  for (let s = 0; s < vowelIndices.length - 1; s += 1) {
    const vLeft = vowelIndices[s];
    const vRight = vowelIndices[s + 1];
    const clusterStart = vLeft + 1;
    const clusterLen = vRight - clusterStart;

    let splitAt = vRight; // default: no onset

    if (clusterLen > 0) {
      const baseCluster = phones.slice(clusterStart, vRight).map(stripStress);
      // Maximal Onset Principle: take longest valid onset suffix of cluster
      let onsetLen = 0;
      for (let len = Math.min(3, clusterLen); len >= 1; len -= 1) {
        if (isValidOnset(baseCluster.slice(clusterLen - len))) {
          onsetLen = len;
          break;
        }
      }
      splitAt = vRight - onsetLen;

      // English checked/lax stressed-vowel ambisyllabic adjustment:
      // e.g. phe·ˈnom·e·non (AA1 M | AH0), e·ˈphem·er·al (EH1 M | ER0), ˈpar·a·digm (EH1 R | AH0)
      const leftStress = getStress(phones[vLeft]);
      const rightStress = getStress(phones[vRight]);
      const leftBase = stripStress(phones[vLeft]);
      const rightSpan = phoneOwner[vRight];
      const nextIsCleEnding = rightSpan && rightSpan.grapheme.toLowerCase() === 'le';
      const consonantSpan = phoneOwner[clusterStart];
      const isSpecialAffixOrDigraphOnset =
        consonantSpan &&
        (consonantSpan.meta === 'affix' ||
          consonantSpan.grapheme.toLowerCase() === 'qu' ||
          consonantSpan.grapheme.toLowerCase() === 'ti' ||
          consonantSpan.grapheme.toLowerCase() === 'ci' ||
          consonantSpan.grapheme.toLowerCase() === 'si' ||
          consonantSpan.grapheme.toLowerCase() === 'sc');

      if (
        clusterLen === 1 &&
        onsetLen === 1 &&
        leftStress === 1 &&
        rightStress === 0 &&
        LAX_VOWELS.has(leftBase) &&
        !nextIsCleEnding &&
        !isSpecialAffixOrDigraphOnset
      ) {
        // Keep the single intervocalic consonant in the stressed lax syllable's coda
        splitAt = vRight;
      }
    }

    // Never split inside an aligned chunk!
    if (splitAt > 0 && splitAt < phones.length) {
      const ownerLeft = phoneOwner[splitAt - 1];
      const ownerRight = phoneOwner[splitAt];
      if (ownerLeft && ownerLeft === ownerRight) {
        // Decide whether the whole chunk belongs to the right syllable or left syllable
        const hasRightVowel = ownerLeft.phoneStart <= vRight && vRight < ownerLeft.phoneEnd;
        const hasLeftVowel = ownerLeft.phoneStart <= vLeft && vLeft < ownerLeft.phoneEnd;
        if (hasRightVowel && !hasLeftVowel) {
          splitAt = ownerLeft.phoneStart;
        } else if (hasLeftVowel && !hasRightVowel) {
          splitAt = ownerLeft.phoneEnd;
        } else {
          // Pure consonant multi-phoneme chunk (e.g. `qu` -> K W vs `x` -> K S)
          const chunkPhones = ownerLeft.arpabet.map(stripStress);
          if (isValidOnset(chunkPhones) && ownerLeft.phoneStart > vLeft) {
            splitAt = ownerLeft.phoneStart;
          } else {
            splitAt = ownerLeft.phoneEnd;
          }
        }
      }
    }

    // Guard monotonicity
    const prevBound = boundaries[boundaries.length - 1];
    if (splitAt < prevBound) splitAt = prevBound;
    boundaries.push(splitAt);
  }

  boundaries.push(phones.length);

  const ranges: Array<{ phoneStart: number; phoneEnd: number }> = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    ranges.push({ phoneStart: boundaries[i], phoneEnd: boundaries[i + 1] });
  }
  return ranges;
}

function isOnsetSilentLead(span: AlignedSpan, nextSpan: AlignedSpan | undefined): boolean {
  if (!nextSpan) return false;
  const g = span.grapheme.toLowerCase();
  const n = nextSpan.grapheme.toLowerCase();
  if (g === 'k' && n.startsWith('n')) return true;
  if (g === 'w' && n.startsWith('r')) return true;
  if (g === 'p' && (n.startsWith('s') || n.startsWith('n'))) return true;
  if (g === 'm' && n.startsWith('n')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Chunk Classification, Magic-E, Insights, Tags & Quiz Target
// ---------------------------------------------------------------------------

function classifyChunkKind(span: AlignedSpan): PhonicsChunkKind {
  if (span.grapheme === "'" || span.grapheme === '-') return 'consonant';
  if (span.arpabet.length === 0) return 'silent';
  if (span.meta === 'affix') return 'affix';
  if (span.meta === 'digraph_special') return 'digraph_special';
  if (span.meta === 'r_controlled') return 'r_controlled';

  const hasVowel = span.arpabet.some(isVowelPhone);
  if (!hasVowel) return 'consonant';

  // Single AH0 -> schwa
  if (span.arpabet.length === 1 && span.arpabet[0] === 'AH0') {
    return 'schwa';
  }
  // R-controlled ER vowel
  if (span.arpabet.length === 1 && stripStress(span.arpabet[0]) === 'ER') {
    return 'r_controlled';
  }
  // Primary stressed vowel
  if (span.arpabet.some((p) => getStress(p) === 1)) {
    return 'stressed_vowel';
  }
  return 'vowel';
}

function detectMagicE(spans: AlignedSpan[]): boolean {
  const LONG_MAGIC_E: Record<string, readonly string[]> = {
    a: ['EY'],
    e: ['IY'],
    i: ['AY'],
    o: ['OW'],
    u: ['UW', 'Y UW'],
  };

  let found = false;
  for (let i = 2; i < spans.length; i += 1) {
    const eSpan = spans[i];
    if (eSpan.arpabet.length !== 0 || eSpan.grapheme.toLowerCase() !== 'e') continue;
    // Must be at word end or immediately before inflectional -s / -d (e.g. makes, hopes, loved)
    const isWordEnd =
      i === spans.length - 1 ||
      (i === spans.length - 2 &&
        (spans[i + 1].grapheme.toLowerCase() === 's' || spans[i + 1].grapheme.toLowerCase() === 'd'));
    if (!isWordEnd) continue;

    const cSpan = spans[i - 1];
    const vSpan = spans[i - 2];
    if (cSpan.arpabet.length === 0 || cSpan.arpabet.some(isVowelPhone)) continue;
    if (cSpan.grapheme.length > 2) continue;
    const vg = vSpan.grapheme.toLowerCase();
    const expected = LONG_MAGIC_E[vg];
    if (!expected) continue;
    const actualBase = vSpan.arpabet.map(stripStress).join(' ');
    if (expected.includes(actualBase)) {
      eSpan.ruleLabel = 'Magic E 静音 e';
      found = true;
    }
  }
  return found;
}

const IRREGULAR_WORD_NOTES: Readonly<
  Record<string, { pattern: string; summary: string; examples: string[] }>
> = {
  colonel: {
    pattern: 'colonel → /ˈkɜːrnəl/',
    summary: '源自法/意语拼写演变，读音与 kernel 完全相同，需整体记忆',
    examples: ['colonel', 'kernel', 'lieutenant'],
  },
  choir: {
    pattern: 'choir → /ˈkwaɪər/',
    summary: '保留古法语拼写，ch 读 /k/，oi 读 /waɪ/',
    examples: ['choir', 'memoir', 'reservoir'],
  },
  bureaucracy: {
    pattern: 'bureau- → /bjʊˈrɑː/',
    summary: '法语借词词根 bureau，重音后移使 eau 读作 /ɑː/',
    examples: ['bureaucracy', 'bureau', 'beau', 'plateau'],
  },
  rendezvous: {
    pattern: '法语借词静音尾音',
    summary: '源自法语，词中 z 与词尾 s 均不发音，ou 读 /uː/',
    examples: ['rendezvous', 'debris', 'ballet', 'bourgeois'],
  },
  bourgeois: {
    pattern: '法语借词 -geois → /ʒwɑː/',
    summary: '法语词源，g 读 /ʒ/，oi 读 /wɑː/，词尾 s 静音',
    examples: ['bourgeois', 'reservoir', 'memoir', 'rendezvous'],
  },
  entrepreneur: {
    pattern: '法语借词 -eur → /ɜːr/',
    summary: '法语词源，词首 en 读 /ɑːn/，词尾 eur 重读为 /ɜːr/',
    examples: ['entrepreneur', 'amateur', 'connoisseur', 'auteur'],
  },
  synecdoche: {
    pattern: '希腊语源词尾 -che → /ki/',
    summary: '希腊语源修辞术语，ch 读 /k/，词尾 e 发 /i/ 音而非静音',
    examples: ['synecdoche', 'epitome', 'hyperbole', 'catastrophe'],
  },
  onomatopoeia: {
    pattern: '希腊语源 -poeia → /ˈpiːə/',
    summary: '希腊语源长词，oei 合读 /iː/，重音在倒数第二音节',
    examples: ['onomatopoeia', 'metamorphosis', 'idiosyncrasy'],
  },
  yacht: {
    pattern: 'yacht → /jɑːt/',
    summary: '荷兰语借词，ch 完全静音，只读 /jɑːt/',
    examples: ['yacht', 'indict', 'subpoena', 'victuals'],
  },
  victuals: {
    pattern: 'victuals → /ˈvɪtəlz/',
    summary: '历史拼写保留拉丁词形，实际读音接近 "vittles"',
    examples: ['victuals', 'colonel', 'indict', 'subtle'],
  },
  subpoena: {
    pattern: 'subpoena → /səˈpiːnə/',
    summary: '法律拉丁术语，b 不发音，oe 读长音 /iː/',
    examples: ['subpoena', 'indict', 'subtle', 'debt'],
  },
  indict: {
    pattern: 'indict → /ɪnˈdaɪt/',
    summary: '法律词汇，受拉丁语拼写影响保留 c 但完全不发音',
    examples: ['indict', 'subpoena', 'verdict', 'subtle'],
  },
  gauge: {
    pattern: 'gauge → /geɪdʒ/',
    summary: 'au 罕见地读作 /eɪ/，容易误拼为 guage',
    examples: ['gauge', 'vague', 'plague', 'league'],
  },
  queue: {
    pattern: 'queue → /kjuː/',
    summary: '法语借词，只需读首字母 q 的音 /kjuː/，后面 ueue 不另发音',
    examples: ['queue', 'clique', 'technique', 'unique'],
  },
};

const SILENT_LETTER_INSIGHTS: Readonly<
  Record<string, { pattern: string; summary: string; examples: string[] }>
> = {
  b: {
    pattern: '静音 b',
    summary: '字母 b 在 t 前或词尾 m 后不发音（历史拉丁语拼写保留）',
    examples: ['subtle', 'debt', 'doubt', 'climb'],
  },
  k: {
    pattern: '静音 k',
    summary: '词首 kn 组合中 k 不发音，只读 /n/',
    examples: ['knight', 'knife', 'know', 'knowledge'],
  },
  w: {
    pattern: '静音 w',
    summary: 'wr 组合及部分固定词中 w 不发音',
    examples: ['write', 'wrong', 'answer', 'sword'],
  },
  p: {
    pattern: '静音 p',
    summary: '希腊语源词首 ps/pn/pt 及 receipt 中 p 不发音',
    examples: ['psychology', 'pneumonia', 'receipt', 'pseudo'],
  },
  g: {
    pattern: '静音 g',
    summary: 'gm/gn 组合中 g 不发音，常提示前元音读长音',
    examples: ['paradigm', 'sign', 'design', 'phlegm'],
  },
  s: {
    pattern: '静音 s',
    summary: '部分法语或古英语词源中字母 s 不发音',
    examples: ['island', 'aisle', 'debris', 'corps'],
  },
  h: {
    pattern: '静音 h',
    summary: 'rh/gh 组合或部分外来词中 h 不发音',
    examples: ['rhythm', 'honest', 'hour', 'ghost'],
  },
  m: {
    pattern: '静音 m',
    summary: '希腊语源词首 mn 组合中 m 不发音，只读 /n/',
    examples: ['mnemonic', 'mnemonics', 'autumn'],
  },
  t: {
    pattern: '静音 t',
    summary: 'stle/sten 结尾及部分法语借词中 t 不发音',
    examples: ['listen', 'castle', 'often', 'ballet'],
  },
  l: {
    pattern: '静音 l',
    summary: '部分词中 l 在 k/m/f/d 前不发音',
    examples: ['walk', 'calm', 'half', 'could'],
  },
  gh: {
    pattern: '静音 gh',
    summary: '历史辅音 gh 现已静音，仅保留在拼写中',
    examples: ['though', 'through', 'night', 'weight'],
  },
  n: {
    pattern: '静音 n',
    summary: '词尾 mn 组合中 n 不发音',
    examples: ['autumn', 'column', 'solemn', 'condemn'],
  },
  c: {
    pattern: '静音 c',
    summary: '部分 sc 组合或历史拼写中 c 不发音',
    examples: ['muscle', 'science', 'scene', 'indict'],
  },
  u: {
    pattern: '静音 u',
    summary: 'gu 组合在元音前 u 不发音，用来保持 g 读硬音 /g/',
    examples: ['guard', 'guess', 'guide', 'guitar'],
  },
  z: {
    pattern: '静音 z',
    summary: '法语借词中此处 z 不发音',
    examples: ['rendezvous', 'laissez', 'chez'],
  },
};

function buildTagsAndInsights(
  normalized: string,
  syllables: readonly PhonicsSyllable[],
  spans: readonly AlignedSpan[],
  hasMagicE: boolean,
): { tags: PhonicsRuleTag[]; insights: PhonicsRuleInsight[] } {
  const tagSet = new Set<PhonicsRuleTag>();
  const scoredInsights: Array<{ priority: number; insight: PhonicsRuleInsight }> = [];
  const seenIds = new Set<string>();

  const pushInsight = (priority: number, insight: PhonicsRuleInsight) => {
    if (seenIds.has(insight.id)) return;
    seenIds.add(insight.id);
    scoredInsights.push({ priority, insight });
  };

  if (syllables.length >= 3) {
    tagSet.add('multisyllable');
  }

  // 1. Curated irregular sight word note
  const irregularNote = IRREGULAR_WORD_NOTES[normalized];
  if (irregularNote) {
    tagSet.add('irregular_sight');
    pushInsight(12, {
      id: `irregular:${normalized}`,
      tag: 'irregular_sight',
      ...irregularNote,
    });
  }

  if (hasMagicE) {
    tagSet.add('magic_e');
    pushInsight(50, {
      id: 'magic_e',
      tag: 'magic_e',
      pattern: '开音节 Magic E',
      summary: '词尾静音 e 提示前面的元音读长音（字母本音）',
      examples: ['make', 'time', 'hope', 'cube'],
    });
  }

  // Inspect aligned spans for silent letters, special digraphs, affixes, r-controlled, vowel teams
  let hasSchwa = false;
  for (const span of spans) {
    const g = span.grapheme.toLowerCase();
    const ipa = phonesToIpa(span.arpabet);

    if (span.arpabet.length === 1 && span.arpabet[0] === 'AH0') {
      hasSchwa = true;
    }

    // Silent letters (excluding trailing Magic E, inflectional -es/-ed e, and apostrophe)
    if (span.arpabet.length === 0 && g !== "'") {
      const isTrailingMagicE = g === 'e' && span.ruleLabel === 'Magic E 静音 e';
      const isRoutineFinalE =
        g === 'e' &&
        (span.end === normalized.length ||
          (span.end === normalized.length - 1 &&
            (normalized.endsWith('s') || normalized.endsWith('d'))));
      if (!isTrailingMagicE && !isRoutineFinalE) {
        tagSet.add('silent_letter');
        const info = SILENT_LETTER_INSIGHTS[g];
        if (info) {
          pushInsight(10, {
            id: `silent:${g}`,
            tag: 'silent_letter',
            ...info,
          });
        } else {
          pushInsight(15, {
            id: `silent:${g}`,
            tag: 'silent_letter',
            pattern: `静音 ${g}`,
            summary: `该词拼写中的字母 ${g} 在实际发音中静音不读`,
            examples: ['subtle', 'island', 'paradigm', 'rendezvous'],
          });
        }
      }
      continue;
    }

    // Irregular vowel-consonant patterns like ough / eau
    if (span.meta === 'irregular') {
      if (g === 'ough') {
        tagSet.add('irregular_sight');
        pushInsight(14, {
          id: 'irregular:ough',
          tag: 'irregular_sight',
          pattern: `ough → /${ipa}/`,
          summary: 'ough 是英语最易混拼写组合之一，不同词发音差异大，建议按词记忆',
          examples: ['through', 'though', 'thought', 'rough'],
        });
      } else if (g === 'eau') {
        tagSet.add('irregular_sight');
        if (!irregularNote || !irregularNote.pattern.includes('eau')) {
          pushInsight(16, {
            id: 'irregular:eau',
            tag: 'irregular_sight',
            pattern: `eau → /${ipa}/`,
            summary: '法语词源三元音组合 eau，常见读音为 /oʊ/、/juː/ 或 /ɑː/',
            examples: ['bureaucracy', 'beautiful', 'bureau', 'plateau'],
          });
        }
      } else if (g === 'augh') {
        tagSet.add('irregular_sight');
        pushInsight(18, {
          id: 'irregular:augh',
          tag: 'irregular_sight',
          pattern: `augh → /${ipa}/`,
          summary: '历史拼写组合 augh，此处整体发长元音 /ɔː/',
          examples: ['caught', 'taught', 'daughter', 'naughty'],
        });
      }
      continue;
    }

    // Special consonant digraphs
    if (span.meta === 'digraph_special') {
      tagSet.add('special_digraph');
      if (g === 'ph') {
        pushInsight(20, {
          id: 'digraph:ph',
          tag: 'special_digraph',
          pattern: 'ph → /f/',
          summary: '希腊语源组合 ph 固定发 /f/ 音，常见于学术与文学词汇',
          examples: ['phenomenon', 'ephemeral', 'philosophy', 'metaphor'],
        });
      } else if (g === 'ch' && ipa === 'k') {
        pushInsight(20, {
          id: 'digraph:ch-k',
          tag: 'special_digraph',
          pattern: 'ch → /k/',
          summary: '希腊语源词中 ch 发清塞音 /k/ 而非 /tʃ/',
          examples: ['chaos', 'chorus', 'echo', 'melancholy'],
        });
      } else if (g === 'ch' && ipa === 'ʃ') {
        pushInsight(20, {
          id: 'digraph:ch-sh',
          tag: 'special_digraph',
          pattern: 'ch → /ʃ/',
          summary: '法语借词中 ch 发柔和的 /ʃ/ 音',
          examples: ['chef', 'machine', 'brochure', 'champagne'],
        });
      } else if (g === 'gh' && ipa === 'f') {
        pushInsight(20, {
          id: 'digraph:gh-f',
          tag: 'special_digraph',
          pattern: 'gh → /f/',
          summary: '词尾 gh 在部分古英语词中发 /f/ 音',
          examples: ['rough', 'cough', 'enough', 'laugh'],
        });
      } else if (g === 'sc') {
        pushInsight(22, {
          id: `digraph:sc-${ipa}`,
          tag: 'special_digraph',
          pattern: `sc → /${ipa}/`,
          summary: `此处 sc 合并发 /${ipa}/ 音（c 不另发 /k/）`,
          examples: ['conscientious', 'conscious', 'science', 'scene'],
        });
      } else if (g === 'qu' || g === 'que') {
        pushInsight(24, {
          id: 'digraph:qu-k',
          tag: 'special_digraph',
          pattern: `${g} → /k/`,
          summary: '法语词源中 qu/que 直接发 /k/，u 不读 /w/',
          examples: ['technique', 'unique', 'antique', 'conquer'],
        });
      } else if (g === 'ti' || g === 'ci' || g === 'si') {
        pushInsight(25, {
          id: `digraph:${g}-${ipa}`,
          tag: 'special_digraph',
          pattern: `${g} → /${ipa}/`,
          summary: `${g} 在元音前发生腭化，合读为 /${ipa}/`,
          examples: ['patient', 'social', 'ancient', 'vision'],
        });
      } else {
        pushInsight(28, {
          id: `digraph:${g}-${ipa}`,
          tag: 'special_digraph',
          pattern: `${g} → /${ipa}/`,
          summary: `字母组合 ${g} 在此处发特殊音 /${ipa}/`,
          examples: ['phenomenon', 'chaos', 'conscientious'],
        });
      }
      continue;
    }

    // High-frequency affixes
    if (span.meta === 'affix') {
      tagSet.add('common_affix');
      if (g === 'tion') {
        pushInsight(30, {
          id: 'affix:tion',
          tag: 'common_affix',
          pattern: `-tion → /${ipa}/`,
          summary: '高频名词后缀 -tion 固定弱读为 /ʃən/，主重音常落于前一音节',
          examples: ['pronunciation', 'juxtaposition', 'nation', 'information'],
        });
      } else if (g === 'sion') {
        pushInsight(30, {
          id: 'affix:sion',
          tag: 'common_affix',
          pattern: `-sion → /${ipa}/`,
          summary: `高频名词后缀 -sion 固定弱读为 /${ipa}/`,
          examples: ['vision', 'decision', 'tension', 'passion'],
        });
      } else if (g === 'tious' || g === 'cious') {
        pushInsight(30, {
          id: `affix:${g}`,
          tag: 'common_affix',
          pattern: `-${g} → /${ipa}/`,
          summary: `高频形容词后缀 -${g} 固定弱读为 /ʃəs/，可整体拼记`,
          examples: ['cautious', 'ambitious', 'conscientious', 'nutritious'],
        });
      } else if (g === 'ture') {
        pushInsight(30, {
          id: 'affix:ture',
          tag: 'common_affix',
          pattern: '-ture → /tʃər/',
          summary: '高频后缀 -ture 固定弱读为 /tʃər/',
          examples: ['architecture', 'nature', 'future', 'literature'],
        });
      } else if (g === 'cial' || g === 'tial') {
        pushInsight(30, {
          id: `affix:${g}`,
          tag: 'common_affix',
          pattern: `-${g} → /ʃəl/`,
          summary: `高频形容词后缀 -${g} 固定弱读为 /ʃəl/`,
          examples: ['quintessential', 'essential', 'social', 'initial'],
        });
      } else if (g === 'ous') {
        pushInsight(38, {
          id: 'affix:ous',
          tag: 'common_affix',
          pattern: '-ous → /əs/',
          summary: '高频形容词后缀 -ous 固定弱读为 /əs/',
          examples: ['ubiquitous', 'curious', 'generous', 'famous'],
        });
      }
      continue;
    }

    // R-controlled vowels
    if (span.meta === 'r_controlled' && g.length >= 2) {
      tagSet.add('r_controlled');
      if (!irregularNote || !irregularNote.pattern.includes(g)) {
        pushInsight(45, {
          id: `rctrl:${g}-${ipa}`,
          tag: 'r_controlled',
          pattern: `${g} → /${ipa}/`,
          summary: `元音受后面 r 影响形成 R 控元音，合读为 /${ipa}/`,
          examples: ['architecture', 'ephemeral', 'paradigm', 'entrepreneur'],
        });
      }
      continue;
    }

    // Multi-letter vowel teams
    if (span.meta === 'vowel_team' && g.length >= 2) {
      tagSet.add('vowel_team');
      if (g === 'igh') {
        pushInsight(35, {
          id: 'vteam:igh',
          tag: 'vowel_team',
          pattern: 'igh → /aɪ/',
          summary: '固定组合 igh 发长元音 /aɪ/，gh 不发音',
          examples: ['knight', 'night', 'insight', 'plight'],
        });
      } else if (g === 'ae') {
        pushInsight(35, {
          id: 'vteam:ae',
          tag: 'vowel_team',
          pattern: `ae → /${ipa}/`,
          summary: '拉丁/希腊学术词源常见拼写 ae，美式英语多读 /ɛ/ 或 /iː/',
          examples: ['aesthetic', 'archaeology', 'encyclopaedia'],
        });
      } else if (g === 'eu') {
        pushInsight(36, {
          id: 'vteam:eu',
          tag: 'vowel_team',
          pattern: `eu → /${ipa}/`,
          summary: '希腊语源元音组合 eu，常发 /juː/ 或 /uː/',
          examples: ['euphemism', 'pneumonia', 'euphoria', 'neurology'],
        });
      } else {
        pushInsight(55, {
          id: `vteam:${g}-${ipa}`,
          tag: 'vowel_team',
          pattern: `${g} → /${ipa}/`,
          summary: `元音组合 ${g} 在此处合读为 /${ipa}/`,
          examples: ['cautious', 'doubt', 'receipt', 'beautiful'],
        });
      }
    }
  }

  if (hasSchwa && syllables.length >= 2) {
    tagSet.add('schwa_reduction');
    pushInsight(70, {
      id: 'schwa',
      tag: 'schwa_reduction',
      pattern: '弱读音节 /ə/',
      summary: '多音节词中的非重读元音常弱化为央元音 /ə/，突出主重音节奏',
      examples: ['phenomenon', 'ephemeral', 'pronunciation', 'melancholy'],
    });
  }

  scoredInsights.sort((a, b) => a.priority - b.priority);
  const insights = scoredInsights.slice(0, 3).map((item) => item.insight);

  return { tags: Array.from(tagSet), insights };
}

function selectQuizTarget(
  word: string,
  spans: readonly AlignedSpan[],
): PhonicsQuizTarget | undefined {
  let bestScore = -1;
  let bestSpan: AlignedSpan | null = null;

  for (const span of spans) {
    const g = span.grapheme.toLowerCase();
    if (!g || g === "'" || g === '-') continue;
    let score = 0;

    if (span.arpabet.length === 0) {
      // Silent consonant > silent vowel (excluding routine trailing e)
      const isTrailingE = g === 'e' && span.end === word.length;
      if (!isTrailingE) {
        score = 100;
      } else if (span.ruleLabel === 'Magic E 静音 e') {
        score = 45;
      } else {
        score = 15;
      }
    } else if (span.meta === 'irregular') {
      score = 95;
    } else if (span.meta === 'digraph_special') {
      score = 90;
    } else if (span.meta === 'affix') {
      score = 80;
    } else if (span.meta === 'vowel_team' && g.length >= 2) {
      score = 70;
    } else if (span.meta === 'r_controlled' && g.length >= 2) {
      score = 60;
    } else if (span.arpabet.some((p) => getStress(p) === 1)) {
      score = 40;
    } else if (span.arpabet.some(isVowelPhone)) {
      score = 25;
    } else {
      score = 10;
    }

    if (score > bestScore) {
      bestScore = score;
      bestSpan = span;
    }
  }

  if (!bestSpan) return undefined;
  const answer = word.slice(bestSpan.start, bestSpan.end).toLowerCase();
  const ipa = phonesToIpa(bestSpan.arpabet);
  const hintIpa = bestSpan.arpabet.length === 0 ? '静音' : `/${ipa}/`;
  const hintRule =
    bestSpan.ruleLabel ??
    (bestSpan.arpabet.length === 0
      ? '静音字母'
      : bestSpan.meta === 'vowel_team'
        ? '元音组合'
        : bestSpan.meta === 'r_controlled'
          ? 'R 控元音'
          : bestSpan.arpabet.some((p) => getStress(p) === 1)
            ? '重读元音'
            : '拼读核心');

  return {
    start: bestSpan.start,
    end: bestSpan.end,
    answer,
    hintIpa,
    hintRule,
  };
}

// ---------------------------------------------------------------------------
// Single-Part & Compound Analysis Builder
// ---------------------------------------------------------------------------

function buildSingleWordAnalysis(
  displayWord: string,
  normalized: string,
  phones: readonly string[],
  source: 'dict' | 'inflected' | 'heuristic',
): EnglishWordPhonics {
  const spans = alignWordToPhones(displayWord, phones);
  const hasMagicE = detectMagicE(spans);
  const sylRanges = syllabifyPhones(phones, spans);

  // Assign every aligned span to a syllable index [0 .. sylRanges.length - 1]
  const sylCount = sylRanges.length;
  const spanSylIndex = new Array<number>(spans.length).fill(0);

  // First pass: assign non-silent spans based on phoneme range
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i];
    if (sp.arpabet.length === 0) {
      spanSylIndex[i] = -1;
      continue;
    }
    // Prefer the syllable containing a vowel of this span, else its first phoneme
    let anchorPhone = sp.phoneStart;
    for (let p = sp.phoneStart; p < sp.phoneEnd; p += 1) {
      if (isVowelPhone(phones[p])) {
        anchorPhone = p;
        break;
      }
    }
    let assigned = sylCount - 1;
    for (let s = 0; s < sylCount; s += 1) {
      if (anchorPhone >= sylRanges[s].phoneStart && anchorPhone < sylRanges[s].phoneEnd) {
        assigned = s;
        break;
      }
    }
    spanSylIndex[i] = assigned;
  }

  // Second pass: assign silent spans cleanly without breaking syllable monotonicity
  for (let i = 0; i < spans.length; i += 1) {
    if (spanSylIndex[i] !== -1) continue;
    let prevSyl = -1;
    for (let k = i - 1; k >= 0; k -= 1) {
      if (spanSylIndex[k] !== -1) {
        prevSyl = spanSylIndex[k];
        break;
      }
    }
    let nextSyl = -1;
    let nextSpan: AlignedSpan | undefined;
    for (let k = i + 1; k < spans.length; k += 1) {
      if (spanSylIndex[k] !== -1) {
        nextSyl = spanSylIndex[k];
        nextSpan = spans[k];
        break;
      }
    }

    if (prevSyl === -1) {
      spanSylIndex[i] = nextSyl === -1 ? 0 : nextSyl;
    } else if (nextSyl === -1) {
      spanSylIndex[i] = prevSyl;
    } else if (prevSyl === nextSyl) {
      spanSylIndex[i] = prevSyl;
    } else if (isOnsetSilentLead(spans[i], nextSpan)) {
      spanSylIndex[i] = nextSyl;
    } else {
      // Inter-syllable silent letters (e.g. `b` in `sub·tle`, `s` in `is·land`, `z` in `ren·dez·vous`) stay on LEFT syllable
      spanSylIndex[i] = prevSyl;
    }
  }

  // Enforce non-decreasing syllable indices so concatenation invariant holds strictly
  for (let i = 1; i < spans.length; i += 1) {
    if (spanSylIndex[i] < spanSylIndex[i - 1]) {
      spanSylIndex[i] = spanSylIndex[i - 1];
    }
  }

  // Group spans into PhonicsSyllable[]
  const groupedSpans: AlignedSpan[][] = Array.from({ length: sylCount }, () => []);
  for (let i = 0; i < spans.length; i += 1) {
    groupedSpans[spanSylIndex[i]].push(spans[i]);
  }

  const syllables: PhonicsSyllable[] = [];
  for (let s = 0; s < sylCount; s += 1) {
    const group = groupedSpans[s];
    if (group.length === 0) continue;

    const sylPhones: string[] = [];
    const chunks: PhonicsChunk[] = [];
    let text = '';

    for (const sp of group) {
      text += sp.grapheme;
      sylPhones.push(...sp.arpabet);
      const kind = classifyChunkKind(sp);
      const chunkIpa = phonesToIpa(sp.arpabet);
      const isPunct = sp.grapheme === "'" || sp.grapheme === '-';
      const chunkResp = isPunct
        ? sp.grapheme
        : sp.arpabet.length === 0
          ? '—'
          : phonesToRespelling(sp.arpabet, false);
      const chunkCue = sp.arpabet.length === 0 ? undefined : phonesToSpeakCue(sp.arpabet, true);
      chunks.push({
        grapheme: sp.grapheme,
        ipa: chunkIpa,
        respelling: chunkResp,
        arpabet: sp.arpabet,
        kind,
        ...(sp.ruleLabel ? { ruleLabel: sp.ruleLabel } : {}),
        ...(chunkCue ? { speakCue: chunkCue } : {}),
      });
    }

    let stress: 0 | 1 | 2 = 0;
    for (const p of sylPhones) {
      const st = getStress(p);
      if (st === 1) {
        stress = 1;
        break;
      }
      if (st === 2 && stress === 0) stress = 2;
    }

    const sylIpa = phonesToIpa(sylPhones);
    const sylResp = phonesToRespelling(sylPhones, stress === 1);
    const sylCue = phonesToSpeakCue(sylPhones, false) || text;

    syllables.push({
      text,
      ipa: sylIpa,
      respelling: sylResp,
      stress,
      speakCue: sylCue,
      chunks,
    });
  }

  const multiSyl = syllables.length > 1;
  const stressPrefix = (st: 0 | 1 | 2) => (multiSyl ? (st === 1 ? 'ˈ' : st === 2 ? 'ˌ' : '') : '');

  const fullIpa = `/${syllables.map((s) => `${stressPrefix(s.stress)}${s.ipa}`).join('')}/`;
  const inlineRuby = syllables.map((s) => `${stressPrefix(s.stress)}${s.ipa}`).join('·');
  const syllableSpelling = syllables.map((s) => `${stressPrefix(s.stress)}${s.text}`).join('·');
  const respelling = syllables.map((s) => s.respelling).join(' · ');

  const { tags, insights } = buildTagsAndInsights(normalized, syllables, spans, hasMagicE);
  const quizTarget = selectQuizTarget(displayWord, spans);

  const isNotable =
    !isCommonEnglishWord(normalized) ||
    syllables.length >= 3 ||
    tags.includes('silent_letter') ||
    tags.includes('irregular_sight') ||
    tags.includes('special_digraph');

  return {
    word: displayWord,
    normalized,
    source,
    ipa: fullIpa,
    syllableSpelling,
    inlineRuby,
    respelling,
    syllables,
    tags,
    insights,
    isNotable,
    ...(quizTarget ? { quizTarget } : {}),
  };
}

function analyzeSinglePart(displayPart: string): EnglishWordPhonics {
  const normalized = displayPart.toLowerCase();
  const direct = lookupDictPhones(normalized);
  if (direct) {
    return buildSingleWordAnalysis(displayPart, normalized, direct, 'dict');
  }
  const inflected = deriveInflectedPhones(normalized);
  if (inflected) {
    return buildSingleWordAnalysis(displayPart, normalized, inflected, 'inflected');
  }
  const heuristic = heuristicG2P(normalized);
  return buildSingleWordAnalysis(displayPart, normalized, heuristic, 'heuristic');
}

function analyzeHyphenatedCompound(displayWord: string): EnglishWordPhonics {
  const parts = displayWord.split('-');
  const analyses = parts.map((p) => analyzeSinglePart(p));

  const combinedSyllables: PhonicsSyllable[] = [];
  const combinedTags = new Set<PhonicsRuleTag>();
  const combinedInsights: PhonicsRuleInsight[] = [];
  const seenInsightIds = new Set<string>();

  let bestQuizTarget: PhonicsQuizTarget | undefined;
  let offset = 0;

  for (let i = 0; i < analyses.length; i += 1) {
    const partAnalysis = analyses[i];
    const isLast = i === analyses.length - 1;
    const partSyllables = partAnalysis.syllables.map((s) => ({
      ...s,
      // Downgrade leading part's primary stress to secondary in compounds (e.g. ˌself-ˈev·i·dent)
      stress: (!isLast && s.stress === 1 ? 2 : s.stress) as 0 | 1 | 2,
      chunks: [...s.chunks],
    }));

    if (!isLast && partSyllables.length > 0) {
      const lastSyl = partSyllables[partSyllables.length - 1];
      lastSyl.text += '-';
      lastSyl.chunks.push({
        grapheme: '-',
        ipa: '',
        respelling: '-',
        arpabet: [],
        kind: 'consonant',
      });
    }

    combinedSyllables.push(...partSyllables);

    for (const tag of partAnalysis.tags) combinedTags.add(tag);
    for (const insight of partAnalysis.insights) {
      if (!seenInsightIds.has(insight.id) && combinedInsights.length < 3) {
        seenInsightIds.add(insight.id);
        combinedInsights.push(insight);
      }
    }

    // Prefer quiz target from the more complex/later part
    if (partAnalysis.quizTarget && (!bestQuizTarget || isLast)) {
      bestQuizTarget = {
        ...partAnalysis.quizTarget,
        start: partAnalysis.quizTarget.start + offset,
        end: partAnalysis.quizTarget.end + offset,
      };
    }

    offset += parts[i].length + 1;
  }

  if (combinedSyllables.length >= 3) {
    combinedTags.add('multisyllable');
  }

  const multiSyl = combinedSyllables.length > 1;
  const stressPrefix = (st: 0 | 1 | 2) => (multiSyl ? (st === 1 ? 'ˈ' : st === 2 ? 'ˌ' : '') : '');

  const fullIpa = `/${combinedSyllables.map((s) => `${stressPrefix(s.stress)}${s.ipa}`).join('')}/`;
  const inlineRuby = combinedSyllables.map((s) => `${stressPrefix(s.stress)}${s.ipa}`).join('·');

  // Render clean syllableSpelling without putting `·` right after `-`
  let syllableSpelling = '';
  for (let i = 0; i < combinedSyllables.length; i += 1) {
    const s = combinedSyllables[i];
    if (i > 0 && !combinedSyllables[i - 1].text.endsWith('-')) {
      syllableSpelling += '·';
    }
    syllableSpelling += `${stressPrefix(s.stress)}${s.text}`;
  }

  const respelling = combinedSyllables.map((s) => s.respelling).join(' · ');

  const source: 'dict' | 'inflected' | 'heuristic' = analyses.every((a) => a.source === 'dict')
    ? 'dict'
    : analyses.some((a) => a.source === 'heuristic')
      ? 'heuristic'
      : 'inflected';

  return {
    word: displayWord,
    normalized: displayWord.toLowerCase(),
    source,
    ipa: fullIpa,
    syllableSpelling,
    inlineRuby,
    respelling,
    syllables: combinedSyllables,
    tags: Array.from(combinedTags),
    insights: combinedInsights,
    isNotable: analyses.some((a) => a.isNotable) || combinedSyllables.length >= 3,
    ...(bestQuizTarget ? { quizTarget: bestQuizTarget } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public Analysis APIs (with LRU Caching)
// ---------------------------------------------------------------------------

export function analyzeEnglishWordPhonics(rawWord: string): EnglishWordPhonics | null {
  if (!isEnglishPhonicsReady()) return null;
  const extracted = extractSingleEnglishWord(rawWord);
  if (!extracted) return null;

  const cached = wordCache.get(extracted);
  if (cached) {
    wordCache.delete(extracted);
    wordCache.set(extracted, cached);
    return cached;
  }

  const result = extracted.includes('-')
    ? analyzeHyphenatedCompound(extracted)
    : analyzeSinglePart(extracted);

  if (wordCache.size >= WORD_CACHE_LIMIT) {
    const oldest = wordCache.keys().next().value;
    if (oldest !== undefined) wordCache.delete(oldest);
  }
  wordCache.set(extracted, result);
  return result;
}

export async function analyzeEnglishWordPhonicsAsync(
  rawWord: string,
): Promise<EnglishWordPhonics | null> {
  const loaded = await ensureEnglishPhonicsLoaded();
  if (!loaded) return null;
  return analyzeEnglishWordPhonics(rawWord);
}

// ---------------------------------------------------------------------------
// Inline Paragraph Runs & Binary-Search Slicing (mirrors studyPinyin.ts)
// ---------------------------------------------------------------------------

function fnv1aHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function runsCacheKey(density: EnglishPhonicsDensity, text: string): string {
  return `${density}:${text.length}:${fnv1aHash(text)}:${text.slice(0, 16)}:${text.slice(-16)}`;
}

/**
 * Synchronously builds inline ruby phonics runs for `text` once the phonics
 * dictionary is loaded. Returns `null` if the engine is still loading or `text`
 * contains no English words.
 *
 * Every UTF-16 code unit in `text` is preserved verbatim and in exact order across runs.
 */
export function buildEnglishPhonicsRuns(
  text: string,
  density: EnglishPhonicsDensity = 'rare',
): EnglishPhonicsRun[] | null {
  if (!isEnglishPhonicsReady() || !text || !HAS_ENGLISH_WORD_RE.test(text)) return null;

  const cacheKey = runsCacheKey(density, text);
  const cached = runsCache.get(cacheKey);
  if (cached) {
    runsCache.delete(cacheKey);
    runsCache.set(cacheKey, cached);
    return cached;
  }

  const runs: EnglishPhonicsRun[] = [];
  const pushPlain = (chunk: string, start: number, end: number) => {
    if (!chunk) return;
    const prev = runs[runs.length - 1];
    if (prev && !prev.ruby && prev.end === start) {
      prev.text += chunk;
      prev.end = end;
    } else {
      runs.push({ text: chunk, start, end });
    }
  };

  let cursor = 0;
  WORD_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = WORD_TOKEN_RE.exec(text)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;

    if (start > cursor) {
      pushPlain(text.slice(cursor, start), cursor, start);
    }
    cursor = end;

    const normalized = token.toLowerCase().replaceAll('\u2019', "'");
    let shouldAnnotate = false;
    let analysis: EnglishWordPhonics | null = null;

    if (density === 'all') {
      if (normalized.length >= 2) {
        analysis = analyzeEnglishWordPhonics(token);
        shouldAnnotate = Boolean(analysis && analysis.inlineRuby);
      }
    } else {
      // 'rare' mode: keep pages calm for adult readers
      if (normalized.length >= 4 && !isTopBasicSightWord(normalized)) {
        const isCommon = isCommonEnglishWord(normalized);
        analysis = analyzeEnglishWordPhonics(token);
        if (analysis && analysis.inlineRuby) {
          const isTricky =
            analysis.tags.includes('silent_letter') ||
            analysis.tags.includes('irregular_sight');
          shouldAnnotate = !isCommon || isTricky;
        }
      }
    }

    if (shouldAnnotate && analysis) {
      runs.push({
        text: token,
        start,
        end,
        ruby: analysis.inlineRuby,
        word: analysis.normalized,
        syllableSpelling: analysis.syllableSpelling,
      });
    } else {
      pushPlain(token, start, end);
    }
  }

  if (cursor < text.length) {
    pushPlain(text.slice(cursor), cursor, text.length);
  }

  if (runsCache.size >= RUNS_CACHE_LIMIT) {
    const oldest = runsCache.keys().next().value;
    if (oldest !== undefined) runsCache.delete(oldest);
  }
  runsCache.set(cacheKey, runs);
  return runs;
}

/**
 * Slices precomputed paragraph phonics runs into `[sliceStart, sliceEnd)` using
 * binary search (exact mirror of `slicePinyinRuns`).
 */
export function sliceEnglishPhonicsRuns(
  runs: readonly EnglishPhonicsRun[],
  sliceStart: number,
  sliceEnd: number,
): EnglishPhonicsRun[] {
  if (runs.length === 0 || sliceEnd <= sliceStart) return [];

  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid].end <= sliceStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const out: EnglishPhonicsRun[] = [];
  for (let i = lo; i < runs.length; i += 1) {
    const run = runs[i];
    if (run.start >= sliceEnd) break;
    const start = Math.max(sliceStart, run.start);
    const end = Math.min(sliceEnd, run.end);
    if (end <= start) continue;
    if (start === run.start && end === run.end) {
      out.push(run);
    } else {
      out.push({
        text: run.text.slice(start - run.start, end - run.start),
        start,
        end,
        ...(run.ruby !== undefined ? { ruby: run.ruby } : {}),
        ...(run.word !== undefined ? { word: run.word } : {}),
        ...(run.syllableSpelling !== undefined ? { syllableSpelling: run.syllableSpelling } : {}),
      });
    }
  }
  return out;
}

const LONG_VOWELS = new Set(['AA', 'AO', 'AW', 'AY', 'ER', 'EY', 'IY', 'OW', 'OY', 'UW']);
const FRICATIVES_AFFRICATES = new Set(['S', 'SH', 'Z', 'ZH', 'F', 'V', 'TH', 'DH', 'CH', 'JH']);
const SONORANTS = new Set(['M', 'N', 'NG', 'L', 'R']);

/**
 * Estimates relative acoustic duration weights for each syllable of a word so
 * real-time syllable highlighting stays closely aligned to slow whole-word TTS.
 * Returns normalized cumulative end positions in `(0, 1]`.
 */
export function estimateSyllableEndFractions(syllables: readonly PhonicsSyllable[]): number[] {
  if (syllables.length === 0) return [];
  if (syllables.length === 1) return [1];

  const weights = syllables.map((syl, idx) => {
    let w = 0;
    const phones = syl.chunks.flatMap((c) => c.arpabet);
    for (const p of phones) {
      const last = p.charCodeAt(p.length - 1);
      const isVowel = last >= 48 && last <= 50;
      const base = isVowel ? p.slice(0, -1) : p;
      if (isVowel) {
        const isLong = LONG_VOWELS.has(base);
        if (last === 49) {
          w += isLong ? 1.85 : 1.5;
        } else if (last === 50) {
          w += isLong ? 1.45 : 1.2;
        } else {
          w += p === 'AH0' ? 0.65 : isLong ? 1.0 : 0.8;
        }
      } else if (FRICATIVES_AFFRICATES.has(base)) {
        w += 0.55;
      } else if (SONORANTS.has(base)) {
        w += 0.42;
      } else {
        w += 0.34;
      }
    }
    if (idx === syllables.length - 1) {
      w += 0.28;
    }
    return Math.max(0.5, w);
  });

  const total = weights.reduce((acc, v) => acc + v, 0);
  let running = 0;
  return weights.map((w, idx) => {
    running += w;
    return idx === syllables.length - 1 ? 1 : running / total;
  });
}

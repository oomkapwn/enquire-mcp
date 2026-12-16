/** One reviewed old-to-successor mutation identity transition. */
export interface ReleaseMutationSuccessorPlanEntry {
  readonly caseNodeSha256: string;
  readonly logicalProjectionSha256: string;
  readonly newId: string;
  readonly nodeSha256: string;
  readonly oldId: string;
  readonly reason: string;
}

/** One current-only identity inserted after an unchanged historical identity. */
export interface ReleaseMutationNewIdentityPlanEntry {
  readonly afterOldId: string;
  readonly caseNodeSha256: string;
  readonly caseTemplateOldId: string;
  readonly expectedOccurrences: number;
  readonly id: string;
  readonly logicalProjectionSha256: string;
  readonly mode: "all" | "first";
  readonly nodeSha256: string;
  readonly ownerId: string;
  readonly problem: string;
  readonly reason: string;
  readonly role: "dependency" | "root";
  readonly sourceId: string;
  readonly witnessAfter: number;
  readonly witnessBefore: number;
  readonly valueDerivation?: {
    readonly fixtureBinding: string;
    readonly fixturePath: string;
    readonly fixtureProperty: string;
    readonly hashInitializerSha256: string;
    readonly kind: "tainted-release-transaction-sha256";
    readonly taintedInitializerSha256: string;
    readonly transactionPath: string;
  };
}

/** One same-ID source whose exact bytes may change after witness review. */
export interface ReleaseMutationChangedSourcePlanEntry {
  readonly allowedChanges: readonly ["/contentSha256"];
  readonly id: string;
  readonly reason: string;
}

/** One historical identity removed from the current graph without a successor. */
export interface ReleaseMutationRetiredIdentityPlanEntry {
  readonly id: string;
  readonly reason: string;
}

/** One historical source identity removed from the current graph. */
export interface ReleaseMutationRetiredSourcePlanEntry {
  readonly id: string;
  readonly reason: string;
}

/** One current-only source identity and its exact AST declaration binding. */
export interface ReleaseMutationNewSourcePlanEntry {
  readonly binding: string;
  readonly declaration?: string;
  readonly id: string;
  readonly inputProperty?: string;
  readonly kind: "constant" | "file";
  readonly legacyExpression: string;
  readonly path?: string;
  readonly readExpression?: string;
  readonly reason: string;
}

/** One exact current-only `mcpbInputs` companion binding. */
export interface ReleaseMutationCurrentMcpbInputPlanEntry {
  readonly expression: string;
  readonly property: string;
  readonly sourceId: string;
}

const RELEASE_MUTATION_V3_SUCCESSOR_TRANSITIONS = [
  {
    oldId: "release.m195",
    newId: "release.m637",
    reason: "consumer metadata mutation now uses the current two-occurrence cardinality"
  },
  {
    oldId: "release.m200",
    newId: "release.m638",
    reason: "consumer permission mutation now uses the current four-occurrence cardinality"
  },
  {
    oldId: "release.m219",
    newId: "release.m563",
    reason: "version synchronization now mutates the structural JSON pointer"
  },
  {
    oldId: "release.m232",
    newId: "release.m564",
    reason: "candidate invocation now binds its exact physical line"
  },
  {
    oldId: "release.m352",
    newId: "release.m661",
    reason: "release visibility mutation now uses the current eleven-occurrence cardinality"
  },
  {
    oldId: "release.m354",
    newId: "release.m662",
    reason: "release visibility polling mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m355",
    newId: "release.m663",
    reason: "release visibility polling guard now uses the current exact command fragments"
  },
  {
    oldId: "release.m356",
    newId: "release.m664",
    reason: "release visibility polling timeout now uses the current exact command fragments"
  },
  {
    oldId: "release.m357",
    newId: "release.m665",
    reason: "release visibility success mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m358",
    newId: "release.m666",
    reason: "release visibility failure mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m359",
    newId: "release.m667",
    reason: "release visibility wait mutation now uses the current fifteen-occurrence cardinality"
  },
  {
    oldId: "release.m367",
    newId: "release.m673",
    reason: "release visibility channel mutation now targets the current exact fragment"
  },
  {
    oldId: "release.m369",
    newId: "release.m674",
    reason: "release visibility timeout mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m370",
    newId: "release.m675",
    reason: "release visibility terminal guard now uses the current all-mode three-occurrence contract"
  },
  {
    oldId: "release.m383",
    newId: "release.m676",
    reason: "GitHub channel mutation now targets the current exact environment handoff"
  },
  {
    oldId: "release.m384",
    newId: "release.m677",
    reason: "GitHub channel invocation now references the successor create-channel source identity"
  },
  {
    oldId: "release.m386",
    newId: "release.m678",
    reason: "GitHub release visibility mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m436",
    newId: "release.m679",
    reason: "GitHub release transaction mutation now uses the current fifteen-occurrence cardinality"
  },
  {
    oldId: "release.m437",
    newId: "release.m680",
    reason: "GitHub channel transaction mutation now targets the current exact environment handoff"
  },
  {
    oldId: "release.m438",
    newId: "release.m681",
    reason: "GitHub channel transaction now references the successor create-channel source identity"
  },
  {
    oldId: "release.m468",
    newId: "release.m696",
    reason: "Basic Node-server negative control now mutates the patched 2.1.3 identity"
  },
  {
    oldId: "release.m472",
    newId: "release.m573",
    reason: "Node floor mutation now covers the added package consumer matrix job"
  },
  {
    oldId: "release.m473",
    newId: "release.m574",
    reason: "engine strict mutation now covers the added package consumer matrix job"
  },
  {
    oldId: "release.m477",
    newId: "release.m695",
    reason: "test fail-open mutation now binds the reviewed 20-minute full-suite boundary"
  },
  {
    oldId: "release.m504",
    newId: "release.m684",
    reason: "package consumer command mutation now uses the current exact command fragments"
  },
  {
    oldId: "release.m508",
    newId: "release.m575",
    reason: "package consumer mutation now scopes its exact multiline command"
  },
  {
    oldId: "release.m520",
    newId: "release.m576",
    reason: "BASH ENV injection now scopes the exact job environment block"
  },
  {
    oldId: "release.m529",
    newId: "release.m577",
    reason: "default shell injection now binds the contents permission boundary"
  },
  {
    oldId: "release.m536",
    newId: "release.m578",
    reason: "early exit mutation now binds the artifact identity guard"
  },
  {
    oldId: "release.m543",
    newId: "release.m579",
    reason: "floating action mutation now scopes the canonical Linux download step"
  },
  {
    oldId: "release.m544",
    newId: "release.m580",
    reason: "digest downgrade mutation now scopes the path and digest pair"
  },
  {
    oldId: "release.m545",
    newId: "release.m581",
    reason: "duplicate packing control became artifact receipt command substitution"
  },
  {
    oldId: "release.m455",
    newId: "release.m697",
    reason: "npm publish tag-ref identity now uses the current six-occurrence cardinality"
  },
  {
    oldId: "release.m196",
    newId: "release.m707",
    reason: "the release deadline guard now occurs four times in the npm-free release workflow"
  },
  {
    oldId: "release.m197",
    newId: "release.m708",
    reason: "the post-gate read helper now occurs five times in the npm-free release workflow"
  },
  {
    oldId: "release.m456",
    newId: "release.m698",
    reason: "npm publish tag-object identity now uses the current three-occurrence cardinality"
  },
  {
    oldId: "release.m457",
    newId: "release.m699",
    reason: "npm publish tag-object binding now uses the current three-occurrence cardinality"
  },
  {
    oldId: "release.m458",
    newId: "release.m700",
    reason: "npm publish commit binding now uses the current three-occurrence cardinality"
  },
  {
    oldId: "release.m459",
    newId: "release.m701",
    reason: "npm publish tag binding now uses the current three-occurrence cardinality"
  }
];

const RELEASE_MUTATION_V3_SUCCESSOR_TARGET_WITNESSES: Readonly<
  Record<
    string,
    {
      readonly caseNodeSha256: string;
      readonly logicalProjectionSha256: string;
      readonly nodeSha256: string;
    }
  >
> = Object.freeze({
  "release.m637": {
    caseNodeSha256: "8aa90566db78de2e50afd6c923a19c11e991de5953e86753e17f43b68b6061b5",
    logicalProjectionSha256: "3400bad35e1a6149faf333703462ced201ae91fa217a7e36adeaa8d704dd05ca",
    nodeSha256: "d8eaf4ed78f2e04f0f458b3f9fb6a51f994c930df9524bd3b12f4e872259080c"
  },
  "release.m638": {
    caseNodeSha256: "b5aacfdeebfb8021a51a396de3c89ccf81d8c76a30c93c4ddd76875a4a0bdb38",
    logicalProjectionSha256: "06e2c4f60817c379079c1b4d44e9f3557034afe3680f7380b465014ebdf5759a",
    nodeSha256: "dff2a5ff02298a691b95c517062174c5023ded4f2d6887f9412fd0d46e84812d"
  },
  "release.m563": {
    caseNodeSha256: "51bc26b0be01072b7df492b509f631b14ba5393f47132b5b71b35dde6fec4e8f",
    logicalProjectionSha256: "34597a45252300f93fbb7213b46cc61f1ec1b219b4f13c4487cd3fcc21adf800",
    nodeSha256: "90bcb5dfaf721645ba4173b029752d0484aa3b3a8e209b93065ee90d4ee9d829"
  },
  "release.m564": {
    caseNodeSha256: "8eb1d5e3b9fe2727aecbe7154fb96cc13082de5b00ac227bd0781ddd0f1de061",
    logicalProjectionSha256: "45a874270298911dc4299e36b88435b713098ec197e7bced04ef5892f2a744c5",
    nodeSha256: "d9234981f583c4ad35646abd081bb685c21ef2c93b2a39d5b9a144c5c15a62eb"
  },
  "release.m661": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "18f01111362c87f71acb8a3c79866edfe4737f86f01a16edbdabb49b261a3cf9",
    nodeSha256: "6f5c2094ab7f730f0630bf780a00993ad0830f54463c18c322e578cfaf7ff3ff"
  },
  "release.m662": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "08f7c7a23c8d98f322eba339adc296556232ffa711583831bc0f4023194fcc70",
    nodeSha256: "b1ec1b3f8761a1d9aaa15077fdfa117ea26240d2247b60cb2cec90e9ddb4a9bd"
  },
  "release.m663": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "2669f7347e47c44fb3fcd2fbc9a5a9ba84a53bbcb970965210890e47c35b58f7",
    nodeSha256: "6947cfb2bf6ed584fcd40e73d0f1d7df13e1294c4a92d6111ac16af1371e2d80"
  },
  "release.m664": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "adf0b08089de3b20aa55f3e8d21c8ee598e3a7e1c65c6a9264e5e10b9771d598",
    nodeSha256: "35cc85f24f1bb4fcc56d5c1a9dad6332d73a86a8f84717378f2084070039fe67"
  },
  "release.m665": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "91a976a41196ff370d08a46237509f1c02dccf100fb8bb55e11289816fc87825",
    nodeSha256: "089986c1d42bd961aed138f567a42726b564d745ea976c0e5b5480cb7b61b08d"
  },
  "release.m666": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "6188f250461af0e901c1b14471fc6f347d754c7b278a802cf997aadf26b2f457",
    nodeSha256: "b5b0ec694663b025c288c49c8254f5ec9abd9f8ac24d05225e6842aa0317b6da"
  },
  "release.m667": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "62ad60d47e4239ef3769469eee0e1e977618f7b848d18683b0de57b6e39733d3",
    nodeSha256: "fd23a9714bc5e9d08d94a21e533d17906029f665def08e928b93e254ea67c9ba"
  },
  "release.m673": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "7071f7d195243e27cfc99370c8c46a4c59c0d992403f91a455afec7678e4ad92",
    nodeSha256: "d21ec8fa3dac6f245375e90341c8e7eb28b17291e8dbd56d5045e8ab15709a51"
  },
  "release.m674": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "fd4e25587d29b55d6e53629dd96204db5bf43dfbaa315230f73192d60805ea31",
    nodeSha256: "96d69b1ab8f78ee301588c7e64c5eccd850529a30f86064a71b11398511d8c29"
  },
  "release.m675": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "61aaffb2e8e5c51ac56884aa7af066a87f9d5b3bcb4cd8ada874b2642717e166",
    nodeSha256: "f6ee1d3f658fa9e64a92915c8cc445ca185f8b76ca3f2979fb04ffecbf6b8fe0"
  },
  "release.m676": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "92a34d2f2264a6e5f52626a54f3a8630136af1d55b57f45a855965dd77a99072",
    nodeSha256: "c94dc9e8338ab2eaeb1ea709ac2c0f71ce8ebe465605bde76b19ec491efd6dc0"
  },
  "release.m677": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "7c215957e1e4113564e5e58cdf3eb3fac5968d9cad255441decc9552b4e05157",
    nodeSha256: "a0cd56d83848a9e4b47e9c19740d88e018815dbfb63ad326aab99a007655e53e"
  },
  "release.m678": {
    caseNodeSha256: "d4ab24adba66307a373666d3ec737c564cab1ba2ddca7a45339be12eb9e48dfc",
    logicalProjectionSha256: "eba61dbce5b72a7cb18e5a55f74b5e2f7753ddb372fb32df17aac84c13b08000",
    nodeSha256: "9d21c40c634ac52f60224e2017bfa451105430c15b8319f873d4609b4fe87f1b"
  },
  "release.m679": {
    caseNodeSha256: "a46e159b0101b43a177f97b61c51d64886b719ca0d2f1e7831a56c3c6d8820a7",
    logicalProjectionSha256: "2a0e7221c4886b4204d6415f254d4778c1557eafb11599bb20a2da07f9dcf8df",
    nodeSha256: "fd23a9714bc5e9d08d94a21e533d17906029f665def08e928b93e254ea67c9ba"
  },
  "release.m680": {
    caseNodeSha256: "2cc37825d3042c21ecde4bcb70fd536dd83e1b088674f6b72961a193c4c06b02",
    logicalProjectionSha256: "b08dd150f7a106745a700d1d4de2e1a27026fe8eb7228d8de88f0bd104a78f40",
    nodeSha256: "c94dc9e8338ab2eaeb1ea709ac2c0f71ce8ebe465605bde76b19ec491efd6dc0"
  },
  "release.m681": {
    caseNodeSha256: "2cc37825d3042c21ecde4bcb70fd536dd83e1b088674f6b72961a193c4c06b02",
    logicalProjectionSha256: "e52ef867e52183b3fc8f5cfb2c915afc5caf9217f58e5779d729abff61a22b98",
    nodeSha256: "a0cd56d83848a9e4b47e9c19740d88e018815dbfb63ad326aab99a007655e53e"
  },
  "release.m696": {
    caseNodeSha256: "c628bc2eb49478f4862a13954516581349d3e04b0a6b0e089cdc90f59ac94367",
    logicalProjectionSha256: "64a419b7f7a53bb8c5bee8875179a5b0d5bde7437703b67c8d59cb387413bd90",
    nodeSha256: "380a874ddf3725bf83aa77b44738e4f05eef9999338870d06c7a5c2c3de94e3c"
  },
  "release.m573": {
    caseNodeSha256: "25e0f175a9edd0010ff37d6e336d6311edd649dae86ca02b0a57c710be925090",
    logicalProjectionSha256: "ce282eb8cbdb494a76c81f68c766019c1116a71a8b2fdb1c4899ec683056ce66",
    nodeSha256: "83a32557f7af8928a3e4c2a51ed1b49298edab03223f3568c3fb63bbfaaa3a09"
  },
  "release.m574": {
    caseNodeSha256: "f60ac08e142f4d7c80780da1bf14b2bcb3f26b4f90d9d2c0a37921bb33c90239",
    logicalProjectionSha256: "8c529f125baf15a7d371838914b1abed6a24fb0eee312e097433b1d5aee26576",
    nodeSha256: "df3c2d8b5f468ca04de6adaaf9b34c38a028b2999ef71f15f1e3565a7fdbb8cf"
  },
  "release.m695": {
    caseNodeSha256: "55ad31f20f9b6b1a18c2193945fb7bb6107b7bf97cab9d75982577cb3070f157",
    logicalProjectionSha256: "ff1b993fee0b871200aafb062ac70c7a4e13da3b2645458754996f3730b5eb2b",
    nodeSha256: "e091817974adf13d0d68a00e2e3584d6b2e4b9e44e56435a628604c85e8125a9"
  },
  "release.m684": {
    caseNodeSha256: "6542d5f5cd593a3ce8ee032d340fcb9fcbd6f7d2169b7b0bffdf62af4e30c13f",
    logicalProjectionSha256: "c26faab5f9a07d5f831d7effb6d2d46a066d950b9db32b36e5265674ddf5a6c4",
    nodeSha256: "b2b4a39da20aa6a580f3fdf0531f1524f8855120985d69404291f2ec0317feff"
  },
  "release.m575": {
    caseNodeSha256: "0294ab432dbba7eb5407bb4da1105c9168b213daab90742a3be30aa60fd99db8",
    logicalProjectionSha256: "8d39c6efa46c0574fc803a8debdfaa6fe1789db3796a98034d58bcfa5a9c3177",
    nodeSha256: "3a8320201759bec9f516c397dfc1d4ac865c89ce899fbe18c287f39466892bd3"
  },
  "release.m576": {
    caseNodeSha256: "d9801c531ea6546ba603760323b940bae9ae2f61628d39870b6c27cfbf15f0c4",
    logicalProjectionSha256: "ffe76e959b32e0a56b6c3b667a74c32981ed8b4af4914fda8aeb14a24a5322ea",
    nodeSha256: "de6c391b2be6daa1e7db645e8c3033784ed868a021d595b2a5025cae3bb74122"
  },
  "release.m577": {
    caseNodeSha256: "40e758f5a1f012fbb1363160cf782334f275b3464761798c0b225afb5a556252",
    logicalProjectionSha256: "55c8247c40dde352fe9d941d14df537c597bdf75d2d5d5609d86bedf831aa3b3",
    nodeSha256: "3c7bcc3d2029e08ed93f399c84d3625817f1d923311f179f7a78e41075868310"
  },
  "release.m578": {
    caseNodeSha256: "4d768a6fe9bddb399267a58a80979778b7c644946d48eddc7bb00b195ef2d61b",
    logicalProjectionSha256: "c18ab849d739aa71686378287e34d9af636627a714086ee25deb4d4776a28a15",
    nodeSha256: "e1b05e91d53c9888fd0c898113f0e978aeb7a5043fb7b04eb915432b04720339"
  },
  "release.m579": {
    caseNodeSha256: "5d51acaa480a048f2147d33c09ff81ec0f96ebf4637f381e5face55fe3eeb62e",
    logicalProjectionSha256: "99d2f30f968bc03aebc54997efdc698a51e1d70b7e39513c693f446f179581a5",
    nodeSha256: "3f0f4bf5cedb6f60ba85a8d70ad4d2b3cf67303d6865d0d080d614c3b40f9fe7"
  },
  "release.m580": {
    caseNodeSha256: "e9d3b33dee1b8bd404c5f51e77bda4204f0fd21d6487efb44c4ce743f64de1a0",
    logicalProjectionSha256: "bf3e3d77ef3e5be43b79227ea3f3317f0fea9ea52c8343a87cf6e153fb4183c8",
    nodeSha256: "def78ef2e6ce1cc8eb746fdc796c8f21d0285baa71ab7863f9ccc59629992c3e"
  },
  "release.m581": {
    caseNodeSha256: "ff39b3433d3b30461a0a893d58eeb15b94223102949a4abe6c5615910c4dcf65",
    logicalProjectionSha256: "cefa5cd27d2032c65d0016b9ae5479685ecd0e2813d67584dbc155818f246683",
    nodeSha256: "ab3c0cc7209bb84effdae99c271197f14da87ce6cd71a31e7a88e563bb0537d6"
  },
  "release.m697": {
    caseNodeSha256: "4958fea237221b8115b7fc87e38c365758908eb3c9bb91bf16197d2db47137e2",
    logicalProjectionSha256: "03b0ff72ed618a9654818b3f5d09f0d685a673f037496591d8363098a761c2f4",
    nodeSha256: "520a8d8b4060e14b424c1c5899af2c41458e3ef71ed240485d746bc81d08276b"
  },
  "release.m698": {
    caseNodeSha256: "7dc1b23744f87c20885a20ee03c12a4d29dede70a6acff4edd6c7e87d1a5e5a4",
    logicalProjectionSha256: "8ec787e34dbde98a72ee4afe13cbd82cef26886b618d5acdfd43f420b6094a00",
    nodeSha256: "005addf6fb5fe12eed092d5aa98b44330ba164c50c131dd70c355f8534957810"
  },
  "release.m699": {
    caseNodeSha256: "444fa133808e583f1c3a00ec0c071a3e28715f0c42952226820ccfb4bd3cda33",
    logicalProjectionSha256: "12d2744760986c0ca252c138be6dd8591af6628fdeec16983c6b27e235343af4",
    nodeSha256: "46a5d8ac3daaf1e862df68a593c83ddfde98d10cca3f243ac2e1d82c7b375412"
  },
  "release.m700": {
    caseNodeSha256: "8fd05cfe2ca255bd403f20a42ea3b0c4ed018290dc6f40e52a8a37d7c337a3c6",
    logicalProjectionSha256: "9638466f303eff9004127c9b73c586221ceb56e57e69fcaff15a4188551e52cb",
    nodeSha256: "d12151c4019ebb2e9cb7f9d31a56dd093f1f5e6837d5ed4d69d7623e5f46ba2e"
  },
  "release.m701": {
    caseNodeSha256: "751e2422d041adc85252edc7a0b57642ebe32f51c04f7f972ab1f632227a04d8",
    logicalProjectionSha256: "247a2bda5e30e9501ec40aab534b061893191fcd18e0302684851843220cfbd7",
    nodeSha256: "46b100ae03f0447ea3667ed3b3791c6e6a485b8b3c7ad07e8355739158a57706"
  },
  "release.m707": {
    caseNodeSha256: "c7df141418f3427e97cd03661a933beed1cb6a054befb479556b0863c5a25d86",
    logicalProjectionSha256: "a7da7e7a9d8021030a666a4a690c80255d883207b63726b8969f094e11278f88",
    nodeSha256: "933a96142f93f557b7358e63147824fc170803394178557590738f631262f679"
  },
  "release.m708": {
    caseNodeSha256: "30ba1d8d9efe0305ee86693db9c463189ecdde0f77c6162d3c35e82e8ff3c616",
    logicalProjectionSha256: "6a24fdd3fd3db3572d1c7e0e565e7fefa5c372412ae3675c626edb3f72d4bf44",
    nodeSha256: "99109386bcce9d7f3b76526f629e07c7fe77112ffa8fd44a7a4f978531be27e7"
  }
});

/** Reviewed successor map; all schema-v2 IDs remain permanently reserved. */
export const RELEASE_MUTATION_V3_SUCCESSORS: readonly ReleaseMutationSuccessorPlanEntry[] = Object.freeze(
  RELEASE_MUTATION_V3_SUCCESSOR_TRANSITIONS.map((entry) => {
    const witness = RELEASE_MUTATION_V3_SUCCESSOR_TARGET_WITNESSES[entry.newId];
    if (witness === undefined) throw new Error(`missing reviewed successor target witness for ${entry.newId}`);
    return { ...entry, ...witness };
  })
);

/** Exhaustive 262-entry old-ID class whose logical projections must remain exactly equal. */
export const RELEASE_MUTATION_V3_UNCHANGED_OLD_IDS: readonly string[] = Object.freeze([
  "release.m189",
  "release.m190",
  "release.m191",
  "release.m192",
  "release.m193",
  "release.m194",
  "release.m198",
  "release.m199",
  "release.m201",
  "release.m202",
  "release.m203",
  "release.m204",
  "release.m205",
  "release.m206",
  "release.m207",
  "release.m208",
  "release.m209",
  "release.m210",
  "release.m211",
  "release.m212",
  "release.m213",
  "release.m214",
  "release.m215",
  "release.m216",
  "release.m217",
  "release.m218",
  "release.m220",
  "release.m221",
  "release.m222",
  "release.m223",
  "release.m224",
  "release.m225",
  "release.m226",
  "release.m231",
  "release.m233",
  "release.m234",
  "release.m235",
  "release.m236",
  "release.m237",
  "release.m238",
  "release.m239",
  "release.m240",
  "release.m241",
  "release.m242",
  "release.m243",
  "release.m244",
  "release.m245",
  "release.m246",
  "release.m306",
  "release.m307",
  "release.m308",
  "release.m309",
  "release.m310",
  "release.m311",
  "release.m312",
  "release.m313",
  "release.m314",
  "release.m315",
  "release.m316",
  "release.m317",
  "release.m318",
  "release.m319",
  "release.m320",
  "release.m321",
  "release.m322",
  "release.m323",
  "release.m324",
  "release.m325",
  "release.m326",
  "release.m327",
  "release.m328",
  "release.m329",
  "release.m330",
  "release.m331",
  "release.m332",
  "release.m333",
  "release.m334",
  "release.m335",
  "release.m336",
  "release.m337",
  "release.m338",
  "release.m339",
  "release.m340",
  "release.m341",
  "release.m342",
  "release.m343",
  "release.m344",
  "release.m345",
  "release.m346",
  "release.m347",
  "release.m348",
  "release.m349",
  "release.m350",
  "release.m351",
  "release.m366",
  "release.m368",
  "release.m371",
  "release.m372",
  "release.m373",
  "release.m374",
  "release.m375",
  "release.m376",
  "release.m377",
  "release.m378",
  "release.m379",
  "release.m380",
  "release.m381",
  "release.m382",
  "release.m385",
  "release.m387",
  "release.m388",
  "release.m389",
  "release.m390",
  "release.m391",
  "release.m392",
  "release.m393",
  "release.m394",
  "release.m395",
  "release.m396",
  "release.m397",
  "release.m398",
  "release.m399",
  "release.m400",
  "release.m401",
  "release.m402",
  "release.m403",
  "release.m404",
  "release.m405",
  "release.m406",
  "release.m407",
  "release.m408",
  "release.m409",
  "release.m410",
  "release.m411",
  "release.m412",
  "release.m413",
  "release.m414",
  "release.m415",
  "release.m416",
  "release.m417",
  "release.m418",
  "release.m419",
  "release.m420",
  "release.m421",
  "release.m422",
  "release.m423",
  "release.m424",
  "release.m425",
  "release.m426",
  "release.m427",
  "release.m428",
  "release.m429",
  "release.m430",
  "release.m431",
  "release.m432",
  "release.m433",
  "release.m434",
  "release.m435",
  "release.m439",
  "release.m440",
  "release.m441",
  "release.m442",
  "release.m443",
  "release.m444",
  "release.m445",
  "release.m446",
  "release.m447",
  "release.m448",
  "release.m449",
  "release.m450",
  "release.m460",
  "release.m461",
  "release.m462",
  "release.m463",
  "release.m465",
  "release.m466",
  "release.m467",
  "release.m469",
  "release.m470",
  "release.m471",
  "release.m474",
  "release.m475",
  "release.m476",
  "release.m478",
  "release.m479",
  "release.m480",
  "release.m481",
  "release.m482",
  "release.m483",
  "release.m484",
  "release.m485",
  "release.m486",
  "release.m487",
  "release.m488",
  "release.m489",
  "release.m490",
  "release.m491",
  "release.m492",
  "release.m493",
  "release.m494",
  "release.m495",
  "release.m496",
  "release.m497",
  "release.m498",
  "release.m499",
  "release.m500",
  "release.m501",
  "release.m502",
  "release.m503",
  "release.m505",
  "release.m506",
  "release.m507",
  "release.m509",
  "release.m510",
  "release.m511",
  "release.m512",
  "release.m513",
  "release.m514",
  "release.m515",
  "release.m516",
  "release.m517",
  "release.m518",
  "release.m519",
  "release.m521",
  "release.m522",
  "release.m523",
  "release.m524",
  "release.m525",
  "release.m526",
  "release.m527",
  "release.m528",
  "release.m530",
  "release.m531",
  "release.m532",
  "release.m533",
  "release.m534",
  "release.m535",
  "release.m537",
  "release.m538",
  "release.m539",
  "release.m540",
  "release.m541",
  "release.m542",
  "release.m546",
  "release.m547",
  "release.m548",
  "release.m549",
  "release.m550",
  "release.m551",
  "release.m552",
  "release.m553",
  "release.m554",
  "release.m555",
  "release.m556",
  "release.m557",
  "release.m558",
  "release.m559",
  "release.m560"
]);

/** Exhaustive 255-entry historical identity class removed from the current graph. */
export const RELEASE_MUTATION_V3_RETIRED_IDENTITIES: readonly ReleaseMutationRetiredIdentityPlanEntry[] = Object.freeze(
  [
    {
      id: "release.m001",
      reason: "the identity text source no longer exists in the release workflow"
    },
    {
      id: "release.m002",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m003",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m004",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m005",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m006",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m007",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m008",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m009",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m010",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m011",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m012",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m013",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m014",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m015",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m016",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m017",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m018",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m019",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m020",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m021",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m022",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m023",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m024",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m025",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m026",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m027",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m028",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m029",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m030",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m031",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m032",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m033",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m034",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m035",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m036",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m037",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m038",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m039",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m040",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m041",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m042",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m043",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m044",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m045",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m046",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m047",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m048",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m049",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m050",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m051",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m052",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m053",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m054",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m055",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m056",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m057",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m058",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m059",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m060",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m061",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m062",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m063",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m064",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m065",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m066",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m067",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m068",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m069",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m070",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m071",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m072",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m073",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m074",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m075",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m076",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m077",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m078",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m079",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m080",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m081",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m082",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m083",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m084",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m085",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m086",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m087",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m088",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m089",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m090",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m091",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m092",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m093",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m094",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m095",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m096",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m097",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m098",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m099",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m100",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m101",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m102",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m103",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m104",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m105",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m106",
      reason: "the MCP Registry publication step no longer exists in the release workflow"
    },
    {
      id: "release.m107",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m108",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m109",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m110",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m111",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m112",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m113",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m114",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m115",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m116",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m117",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m118",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m119",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m120",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m121",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m122",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m123",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m124",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m125",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m126",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m127",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m128",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m129",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m130",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m131",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m132",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m133",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m134",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m135",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m136",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m137",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m138",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m139",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m140",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m141",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m142",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m143",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m144",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m145",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m146",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m147",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m148",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m149",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m150",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m151",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m152",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m153",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m154",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m155",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m156",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m157",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m158",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m159",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m160",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m161",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m162",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m163",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m164",
      reason: "the declarative npm publication and MCP Registry identity was retired with its removed source"
    },
    {
      id: "release.m165",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m166",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m167",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m168",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m169",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m170",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m171",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m172",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m173",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m174",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m175",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m176",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m177",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m178",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m179",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m180",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m181",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m182",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m183",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m184",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m185",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m186",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m187",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m188",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m227",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m228",
      reason: "the npm publish step-order sentinel was retired with the removed npm publication step"
    },
    {
      id: "release.m247",
      reason: "the canonical npm tarball assignment root was retired with the removed npm publication step"
    },
    {
      id: "release.m248",
      reason: "the npm pack timeout dependency was retired with the removed npm publication step"
    },
    {
      id: "release.m249",
      reason: "the canonical npm manifest assignment root was retired with the removed npm publication step"
    },
    {
      id: "release.m250",
      reason: "the npm manifest basename dependency was retired with the removed npm publication step"
    },
    {
      id: "release.m251",
      reason: "the npm artifact receipt command substitution was retired with the removed npm publication step"
    },
    {
      id: "release.m451",
      reason: "the npm channel-advance ordering identity was retired with the removed npm publication step"
    },
    {
      id: "release.m452",
      reason: "the npm channel-advance latest-only identity was retired with the removed npm publication step"
    },
    {
      id: "release.m229",
      reason: "the identity text source no longer exists in the release workflow"
    },
    {
      id: "release.m230",
      reason: "the identity text source no longer exists in the release workflow"
    },
    {
      id: "release.m252",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m253",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m254",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m255",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m256",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m257",
      reason: "the npm publication command no longer exists in the release workflow"
    },
    {
      id: "release.m258",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m259",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m260",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m261",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m262",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m263",
      reason: "the npm publication command no longer exists in the release workflow"
    },
    {
      id: "release.m264",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m265",
      reason: "the npm publication command no longer exists in the release workflow"
    },
    {
      id: "release.m266",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m267",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m268",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m269",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m270",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m271",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m272",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m273",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m274",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m275",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m276",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m277",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m278",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m279",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m280",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m281",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m282",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m283",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m284",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m285",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m286",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m287",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m288",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m289",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m290",
      reason: "the identity text source no longer exists in the release workflow"
    },
    {
      id: "release.m291",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m292",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m293",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m294",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m295",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m296",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m297",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m298",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m299",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m300",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m301",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m302",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m303",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m304",
      reason: "the npm provenance and MCP Registry evaluators were removed from the release-integrity script"
    },
    {
      id: "release.m305",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m353",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m360",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m361",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m362",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m363",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m364",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m365",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m453",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m454",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    },
    {
      id: "release.m464",
      reason: "the npm publication and MCP Registry steps no longer exist in the release workflow"
    }
  ]
);

const SPLIT_RELEASE_CONTRACT_PROBLEM =
  "split release jobs must preserve exact handoff, authority, publication, and stable-only registry semantics";
const SPLIT_RELEASE_LOGICAL_PROJECTION_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "release.m582": "63393625e93899cec93acdc18a9acaddf64910c66c39aa856bbe42b03c3059b1",
  "release.m583": "ddda4ad2a8eb8afef26a285dcf59a626433256e92dd2bf489f8458f74245ffc5",
  "release.m584": "8f5005b1e10ffaa507be24f2221269659ac3b78008c45109a9c0673552c21020",
  "release.m585": "bc31c3f01726617d53ec3fef5ea7afde4c9009612c553e1c1df47bcf5a717e7a",
  "release.m586": "500c64da915248b7055013603a603b511cfd51c4a666a06b8d03503232e52622",
  "release.m587": "21212eac5719c5c9452eb445df07ab832ab0351834e50be73a603b409011e3b9",
  "release.m588": "e6ed5cc712f83d1f2c02bc4ec5b74172cee13415f308df05c2b302a2fd5b7858",
  "release.m589": "2a9e4a52986d89ee667bb72c50635623ad9f333cd75e564f79b9ec93f956a399",
  "release.m590": "fe02884f92287a61754bc16f29a56ee4a83fe030aef4e746e4bc647b4efabc93",
  "release.m591": "7360ab0123bd680245756da4ddd60efcff3feaee7abe37bfe3263637d2ca326a",
  "release.m592": "3854afa9582dad54f6d2e4d463627ee947b81a60eeb5213ffc298b8cbe303758",
  "release.m593": "f3558fa707946ed651adc2c9c9844639d59e3a7a16c8e84300fdc80bd4bfb00c",
  "release.m594": "5f1f54b7630048986b4f0596cd18d88a91d44f2b6106be434b7f5d76073077d4",
  "release.m595": "414c33a481dde66164eedcf27f875a66a3eeaf4f25861e5179683bccea55ff32",
  "release.m596": "dab51d6f1636f8523cb4edc1fd980128b0279428b46d1235cd85da6bd1877bee",
  "release.m597": "0ac4b8f4012945c09860b8de71933476887c39cdfff97b55fb3e35bb5390f624",
  "release.m598": "d44c37fa763a6c832bbb758082c9c99b02fd893a4caf24c62460222ad89fd784",
  "release.m599": "1cacb16e63ae597d0630ab4657678c9dccd3b21993925c9d87ab07fedb8632a5",
  "release.m600": "9a368a04115fc9c3155742255bfac2661706f16d42345a9558000aa37dd8e725",
  "release.m601": "64d5b29653c05e19983ab719da8a2caf02339378607243c3cb023731fcfc4ff4",
  "release.m602": "caffde55dae4b08f7470273584ea20929675c98ba6c0f036b6c0030331b9f3cc",
  "release.m603": "a21b410eb9dfb07c2ec753d7e03c92e1f6cd9c3d64e71fd8954dedabfb041b35",
  "release.m604": "95487a0cfd6a19ed74fafb8677635747aadddd6e0fb9d38899dc06e734f432f9",
  "release.m605": "a2e087c2cf2e22625f0b859b1622f5862752b75213e00e133dcf8e874f8cf262",
  "release.m606": "84de88997aa3aa516aac67f546215306c5a8c9254608b4d82c3ef30670616a10",
  "release.m607": "e03b58ac0268e64ab08f7db7087c07fa63557d2426ac3011b0935cb34d0e74c7",
  "release.m608": "19c0be8c379cadccc5e3200f23a621025e21970f678501a25f22321368f96e55",
  "release.m609": "ddd437d44d3b6bd6c5fcc11624b42ac7e78d1b54584da272140e2dc4292d8aa0",
  "release.m610": "65f29f730f6942b10d2e195478be476fb9d231cd2ef41bfd908da7efa8cf14f7",
  "release.m611": "fc1df41a01b344b634a2e90da7754f6ccabc4a6e058dc5672d0e412d14bf639f",
  "release.m612": "b45558c75d55148899319de095a7db991780337a496424ad7803895180eddb84",
  "release.m613": "003e8ed44922be8486358dedd726e941e09494b1f8eb28efab9acda2382a5d52",
  "release.m614": "f2ab9662b447458d975eebf5817e1599f060444a6746e86b024311fc1b6fc07d",
  "release.m615": "ca86c3f2338790c2d05b99b085e1bdd78a444eb9a45241994f3a391d5d516563",
  "release.m616": "8575647f1fe128b704544a08bbcf6e8f372de5609b3425fae30b6775867a088d",
  "release.m617": "90df26f1b424d6327b23fc006048a9c69247daab617910c9220d82ebc2419ad1",
  "release.m618": "2912977b1587fbd5bd2da0e2664ee4dcc5848842227a5a2786a6251e8aa01cd0",
  "release.m619": "0be4da3ed3982243d1441be97f0803318ccb732a738103946f2e82ed3c6c7bf4",
  "release.m620": "f545b21ae688f55a33873094024b0ee1ddbc9415b77b6a44a0b2766d9e6f4304",
  "release.m621": "dbb6fb94d8343a26426640eee9a0b1426be19514bb11a1047548946d4a48f987",
  "release.m622": "987ef5fccbd40971b63ce76cd677e3f751a8887b988fa3cd41fa10e3b2fb2200",
  "release.m623": "0b043ef73b95e8a00ab543c1af17254a7f84229ae9d55ee506935e3465ea57d1",
  "release.m624": "43e00a2a21c34afba5cfdee46e2e7b7df26f042ea3ea7fe6e86ec7a62ce57873",
  "release.m625": "c867c864a16156f63f2aba1145efee778a6c9715793aad3b208228b03ecde5f6",
  "release.m626": "8e484b42c87d9f8df165c9b736bb0ec9cc59e3dc68f68916e5e405e8294da717",
  "release.m627": "0836c7991784db5e0fa321663dc5e706573537852e1ebfdc53f249989237b65a",
  "release.m685": "6a8bbc144f5c1777225d8ffda7369213ba0da37bcf827c417f0aa59bedff9802",
  "release.m686": "3d700cb3c5bfdd3f95a7b5241cc9ae4d55d942278812a5a63f05c313ecdbaeb9",
  "release.m687": "a9e4a445c261ec23cc5c219faf184fea5ad8c0f8a129dda12540f808596b01dd",
  "release.m688": "c930d5c20919f128dfd1c5ee840199abd0907487db55606f24b226820f00ce01",
  "release.m689": "1e357e51e01617f106010ea8edd7dbc165ef3b0ca02295a112ead086aa0ec4e9",
  "release.m690": "48268da13a7bca0966155c029c2de93aa20de9a8c1717936078f48956cbaa8f4",
  "release.m691": "612af29dc2379c70f334c95e3dc921927c078e4fafc92557c7e078f26a7fc138",
  "release.m692": "1e8e2262a6cc2cd98d386c76ff54c29ba7df6f846280c806b13b9eaca2965d29",
  "release.m693": "e04195d3c7b28c1d4cbd1bc23c358879c6f0f94593de8b02ac63619e06f1e50d",
  "release.m702": "bce08be06763c2b70c8b95c58d1a601a8cded1c3db95bea697b4b4bbc02a7234",
  "release.m703": "f6c6b2679def440620db9ff40636130878ded47a6107bec0300a40e054b74dd1",
  "release.m704": "5430da730396b30b34833c519de146f5d414eee02cdbf054240bb83984f9fc7f",
  "release.m705": "5fcfe6251132dcc3be72fc95d0c35e66ad541d961611f7b466b588e14caa3bc3",
  "release.m706": "fa1596803bf03a15f81a3ca8286570363c6792579d76a703969716670269e5af"
});
const SPLIT_RELEASE_CASE_NODE_SHA256: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(
    Array.from({ length: 45 }, (_, index) => [
      `release.m${582 + index}`,
      "f0589fc81ef309f34760347e7e4d020c921026eaee8b0b78c6e3c3c48f3d6f0b"
    ])
  ),
  "release.m627": "565e51417cb33f90fb5fe24597d07d5dbd59b90de11357244b1bf50ad6e5b431",
  ...Object.fromEntries(
    Array.from({ length: 9 }, (_, index) => [
      `release.m${685 + index}`,
      "f0589fc81ef309f34760347e7e4d020c921026eaee8b0b78c6e3c3c48f3d6f0b"
    ])
  ),
  "release.m702": "e2e197ca03973595c9a25df36283b55bc9405740ca58f6d1cf4ce45bb48b006c",
  "release.m703": "e2e197ca03973595c9a25df36283b55bc9405740ca58f6d1cf4ce45bb48b006c",
  "release.m704": "e2e197ca03973595c9a25df36283b55bc9405740ca58f6d1cf4ce45bb48b006c",
  "release.m705": "e2e197ca03973595c9a25df36283b55bc9405740ca58f6d1cf4ce45bb48b006c",
  "release.m706": "e2e197ca03973595c9a25df36283b55bc9405740ca58f6d1cf4ce45bb48b006c"
});

function splitReleaseIdentity(
  id: string,
  nodeSha256: string,
  reason: string,
  mode: "all" | "first" = "first",
  expectedOccurrences = 1,
  options: {
    readonly ownerId?: string;
    readonly role?: "dependency" | "root";
    readonly sourceId?: string;
    readonly valueDerivation?: ReleaseMutationNewIdentityPlanEntry["valueDerivation"];
  } = {}
): ReleaseMutationNewIdentityPlanEntry {
  const logicalProjectionSha256 = SPLIT_RELEASE_LOGICAL_PROJECTION_SHA256[id];
  const caseNodeSha256 = SPLIT_RELEASE_CASE_NODE_SHA256[id];
  if (logicalProjectionSha256 === undefined) throw new Error(`missing logical projection for ${id}`);
  if (caseNodeSha256 === undefined) throw new Error(`missing case-node projection for ${id}`);
  return {
    afterOldId: "release.m001",
    caseTemplateOldId: "release.m214",
    caseNodeSha256,
    expectedOccurrences,
    id,
    logicalProjectionSha256,
    mode,
    nodeSha256,
    ownerId: options.ownerId ?? id,
    problem: SPLIT_RELEASE_CONTRACT_PROBLEM,
    reason,
    role: options.role ?? "root",
    sourceId: options.sourceId ?? "fixture.release-workflow",
    witnessAfter: mode === "all" ? 0 : expectedOccurrences - 1,
    witnessBefore: expectedOccurrences,
    ...(options.valueDerivation === undefined ? {} : { valueDerivation: options.valueDerivation })
  };
}

/** Reviewed 57-entry current-only map: 56 roots and one source dependency. */
export const RELEASE_MUTATION_V3_NEW_IDENTITIES: readonly ReleaseMutationNewIdentityPlanEntry[] = Object.freeze([
  {
    afterOldId: "release.m189",
    caseTemplateOldId: "release.m189",
    caseNodeSha256: "938e64a2361332e88582bb9cd98e0facf7fc4f71aab1203e8936491c9ee5b4a0",
    expectedOccurrences: 1,
    id: "release.m561",
    logicalProjectionSha256: "515c7f8bd51eac510e7f8256658c18e15a3239a97fc501f544f09478807c1ac3",
    mode: "first",
    nodeSha256: "71b1e7fac0ae69f325e876e76f090b116d520343f4ac7ac09218b31d7bff1764",
    ownerId: "release.m561",
    problem: "package-consumer must exercise the installed npm bin shim on every platform",
    reason: "installed npm bin shim execution gained a causal negative root",
    role: "root",
    sourceId: "script.package-consumer",
    witnessAfter: 0,
    witnessBefore: 1
  },
  {
    afterOldId: "release.m189",
    caseTemplateOldId: "release.m189",
    caseNodeSha256: "09551502394a2e471a50cbf99d5287181f8fa7a6c6af43ac1687cd5c7ac8ef65",
    expectedOccurrences: 1,
    id: "release.m562",
    logicalProjectionSha256: "d4d608ab5631a3919e4d5d317d2cefb2275ccf74fa7c15c8ef333d27ea25c87f",
    mode: "first",
    nodeSha256: "d7b858303eccadfd31b674f1f4b4d3a11f04c0e3581c7fe8ad387244833356da",
    ownerId: "release.m562",
    problem: "package-consumer full lane must resolve and load every declared optional dependency",
    reason: "optional dependency loadability gained a causal negative root",
    role: "root",
    sourceId: "script.package-consumer",
    witnessAfter: 0,
    witnessBefore: 1
  },
  splitReleaseIdentity(
    "release.m582",
    "0e0c9fec36ce59e2374b5df73d76aebe76f73f9aaf9665aceac39de6f18f6240",
    "split workflow gained an unexpected legacy publish-job negative root"
  ),
  splitReleaseIdentity(
    "release.m590",
    "c9065a067f3cd0be1dd8ef6a769bcf1de434e56e48e594494f13b043683b1d7b",
    "split workflow gained a root-permissions closure negative root"
  ),
  splitReleaseIdentity(
    "release.m591",
    "9cd85558a29c904c8b6362638a4afe0e930a74d531733353ceee28325a71452c",
    "split handoff gained a digest-comparison direction negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m592",
    "c357dc7464390d87eb68954e73647e17384932fc99329f885b858837e98b960a",
    "split handoff gained an inner-checksum bypass negative root",
    "first",
    2
  ),
  splitReleaseIdentity(
    "release.m593",
    "824f6e57d53410c08574815284a231e6cc87dcb5b574b9f9faec6a33ce2146fd",
    "split handoff gained a closed-inventory negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m594",
    "ab5ff973f288314a6b150fe47f8925c26c0fee0f8cf2763f38d60db8704b02be",
    "privileged split jobs gained a checkout-prohibition negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m595",
    "42069747a70b70fa6ecf83757f8a494bf5d9dcaf7d7e75a2c0422a935d123688",
    "privileged split jobs gained an unreviewed-command negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m596",
    "401e3a8f37579eacef07a8bf37d832cc84023bfdde8304edca79880ba0f6a2e7",
    "privileged split jobs gained a reviewed-source digest negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m597",
    "fd043e594edbaa292d89664c3fbfc8852666209f758ad78c623d8140ea36878e",
    "privileged split jobs gained an exact-shell negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m598",
    "7943d6435502ab76646898622e07ba187a1a7773defb794943a0fcafb2a84ecd",
    "privileged split jobs gained a conditional-skip negative root",
    "first",
    1
  ),
  splitReleaseIdentity(
    "release.m607",
    "408ced2bc6aa773336063ceb77f06e13c09eda66b53b394f79107d61793e6101",
    "GitHub publication gained a job-level condition negative root"
  ),
  splitReleaseIdentity(
    "release.m608",
    "14b56daa22177a82a8ec232cd1cd39b0a647bc24064b126229dade9591ada331",
    "GitHub publication gained a continue-on-error negative root"
  ),
  splitReleaseIdentity(
    "release.m611",
    "b62b774f49599955b8550b0c149bd9e1400d5afecaaeefbd35a1e0c90b5e27ea",
    "all split handoffs gained a digest-comparison negative root",
    "all",
    1
  ),
  splitReleaseIdentity(
    "release.m612",
    "e43af35b2a253f18121822b81b7f9927fd4743102b39ff99590e0bfe2675e86b",
    "all split handoffs gained an inner-checksum negative root",
    "all",
    2
  ),
  splitReleaseIdentity(
    "release.m613",
    "89a2c5d6ea207c3d0c97c8f7fa3b48a0e7fbf3c03c1ff6212fada5d113ea7682",
    "all split handoffs gained a zip-inventory negative root",
    "all",
    1
  ),
  splitReleaseIdentity(
    "release.m614",
    "efc1ff7924dc6567cacdd7d0c38a1a3fa3ee591fc2348d3a88360f2a28d15fcc",
    "split handoff inventory gained a source-dependent extra-file negative root",
    "all",
    1,
    { sourceId: "release.m615" }
  ),
  splitReleaseIdentity(
    "release.m615",
    "a3e3e3cb5c2c571ad1bf62a552b5f12d057a64dd3e96b8a7bccd8619b1ef29ae",
    "split handoff inventory gained an injected-file source dependency",
    "first",
    1,
    { ownerId: "release.m614", role: "dependency" }
  ),
  splitReleaseIdentity(
    "release.m618",
    "72846dbccdb35bf147d0e3badd55dbb98a37b1e7f15dfdf0d12c046f8565b500",
    "handoff assembly gained a post-assembly mutation negative root"
  ),
  splitReleaseIdentity(
    "release.m619",
    "0a9c17a31fdf621767a07e2a0b3832146daf8362c5fb9e6b1d669c9df7c79090",
    "all privileged network steps gained a GitHub-host negative root",
    "first",
    3
  ),
  splitReleaseIdentity(
    "release.m620",
    "e942e99afe51f721ad06b8d99bce28bf21da79dde5ca544ccaaa304b3bbb5673",
    "GitHub publication gained an enterprise-token injection negative root"
  ),
  splitReleaseIdentity(
    "release.m621",
    "c8bed83cb5835b5f9f6148501b7e34ecbf691bc84c7f652bfc07f31370150053",
    "Basic MCPB re-verification gained a continue-on-error negative root"
  ),
  splitReleaseIdentity(
    "release.m622",
    "7a4c9677ed3732862bfcd8212f5ed5b66e092bf96f5f2c4785cf0ce65e337b75",
    "source verification gained an exact-shell negative root"
  ),
  splitReleaseIdentity(
    "release.m623",
    "87a90c927d8a1425023452a0b392d807350dc543dabb9ba3f69c1bdf36fa2ddb",
    "release root gained a defaults-shell injection negative root"
  ),
  splitReleaseIdentity(
    "release.m624",
    "688870ecc052a5d4bf437085181f6b20396181c95310fe7d6dc721dd4e3edbe5",
    "release root gained an environment injection negative root"
  ),
  splitReleaseIdentity(
    "release.m625",
    "56a21a37721aae95fa75ee04c386b108a1dab51b7ea1dba51eefe438e0556ca8",
    "release concurrency gained a cancellation negative root"
  ),
  splitReleaseIdentity(
    "release.m627",
    "233b52f00322d9cb29c25a7a2519eb5edf74ded61f966795af82ae8721b00a06",
    "split handoff gained a transaction-source digest negative root",
    "first",
    1,
    {
      valueDerivation: {
        fixtureBinding: "SPLIT_CONTRACT_SHA256",
        fixturePath: "tests/release-split-contract-fixtures.ts",
        fixtureProperty: "githubTransactionSource",
        hashInitializerSha256: "2c7bfeb92c3ccd4ee46bb3f31a1229704a9b4950090bebdec344b2061651d532",
        kind: "tainted-release-transaction-sha256",
        taintedInitializerSha256: "440392c288a9088b2be06d90466af6d09effa2ed038972af5e2ac3949dbcea18",
        transactionPath: ".github/scripts/release-mcpb-github-transaction.sh"
      }
    }
  ),
  splitReleaseIdentity(
    "release.m702",
    "e6c4fac2d3ddfc50fb445bd21158ffcadfa103fb4f2e641be9af74ed60d96511",
    "GitHub Release asset inventory gained a dropped-asset negative root",
    "all",
    3
  ),
  splitReleaseIdentity(
    "release.m703",
    "fcb6683c1ccdd56b1e3c3b8f5cb99a589bd6d1be688526d0b4db982ebf5772a9",
    "Full release archive gained an unbound canonical manifest negative root"
  ),
  splitReleaseIdentity(
    "release.m704",
    "a58ccf719f0ddc83559faafbc1cbf4d03bc98bb7325d1069b7cb9495b1d09ee9",
    "GitHub Release job gained an extra dependency negative root"
  ),
  splitReleaseIdentity(
    "release.m705",
    "211b6c3c57202af09363a838f2b6bd7a042d241472e511dd9593536533432970",
    "release transaction gained an external npm publication negative root"
  ),
  splitReleaseIdentity(
    "release.m706",
    "9d71b3008c86c559881d44aa3ed2db1a21513060df8553eb9841128f8e2f2f79",
    "release transaction gained a release directive read negative root"
  )
]);

/** Retained source slots whose current bytes require one exact witnessed leaf change. */
export const RELEASE_MUTATION_V3_CHANGED_SOURCES: readonly ReleaseMutationChangedSourcePlanEntry[] = Object.freeze(
  [
    "document.api",
    "fixture.release-workflow",
    "manifest.mcpb",
    "manifest.package-lock",
    "manifest.package-json",
    "script.mcpb-consumer",
    "script.package-consumer",
    "script.protocol-conformance",
    "script.release-integrity",
    "script.release-transaction",
    "script.version-consistency",
    "script.version-sync",
    "source.cli",
    "source.cli-help",
    "source.server-ts",
    "workflow.ci",
    "workflow.release-raw"
  ].map((id) => ({
    id,
    allowedChanges: ["/contentSha256"] as const,
    reason: "reviewed source bytes changed while catalogue identity stayed fixed"
  }))
);

/** Exhaustive 9-entry retained-source class whose complete projections must remain equal. */
export const RELEASE_MUTATION_V3_UNCHANGED_SOURCES: readonly string[] = Object.freeze([
  "fragment.github-release-transaction-tail",
  "fragment.mcpb-actions-artifact-download",
  "fragment.release-visibility-duplicate-guard",
  "fragment.release-visibility-poll",
  "fragment.release-visibility-timeout-guard",
  "fragment.release-visibility-wait",
  "script.mcpb-build"
]);

/** Historical constant sources removed rather than silently repurposed. */
export const RELEASE_MUTATION_V3_RETIRED_SOURCES: readonly ReleaseMutationRetiredSourcePlanEntry[] = Object.freeze([
  {
    id: "fragment.npm-pack-command",
    reason: "release publication now consumes the canonical CI-built npm artifact"
  },
  {
    id: "fragment.github-create-channel",
    reason: "GitHub publication now derives the channel from the reviewed release environment handoff"
  },
  {
    id: "fragment.npm-publish-command",
    reason: "npm publication gained an explicit provenance environment and CLI-precedence contract"
  },
  {
    id: "workflow.registry-publish-step",
    reason: "the MCP Registry publication step no longer exists in the release workflow"
  },
  {
    id: "fragment.npm-provenance-audit-command",
    reason: "the npm provenance audit command no longer exists"
  },
  {
    id: "fragment.npm-provenance-evaluator-command",
    reason: "the npm provenance evaluator command no longer exists"
  }
]);

/** Six current-only sources: four constants plus two split-workflow file companions. */
export const RELEASE_MUTATION_V3_NEW_SOURCES: readonly ReleaseMutationNewSourcePlanEntry[] = Object.freeze([
  {
    id: "fragment.github-create-channel-v4",
    binding: "githubCreateChannelSource",
    kind: "constant",
    declaration: "rawCreateChannel",
    legacyExpression: "rawCreateChannel",
    reason: "current GitHub create-channel bytes have a new semantic source identity"
  },
  {
    id: "script.entrypoint",
    binding: "entrypointSource",
    inputProperty: "entrypoint",
    kind: "file",
    legacyExpression: "mcpbInputs.entrypoint",
    path: "scripts/lib/entrypoint.mjs",
    readExpression: 'readFileSync(new URL("../scripts/lib/entrypoint.mjs", import.meta.url), "utf8")',
    reason: "split privileged jobs now consume the reviewed entrypoint source directly"
  },
  {
    id: "script.npm-artifact",
    binding: "npmArtifactSource",
    inputProperty: "npmArtifact",
    kind: "file",
    legacyExpression: "mcpbInputs.npmArtifact",
    path: "scripts/npm-package-artifact.mjs",
    readExpression: 'readFileSync(new URL("../scripts/npm-package-artifact.mjs", import.meta.url), "utf8")',
    reason: "split privileged jobs now consume the reviewed npm artifact source directly"
  }
]);

/** Exact 16-peer current `mcpbInputs` companion closure, separate from frozen schema v2. */
export const RELEASE_MUTATION_V3_CURRENT_MCPB_INPUTS: readonly ReleaseMutationCurrentMcpbInputPlanEntry[] =
  Object.freeze([
    {
      property: "manifest",
      expression: 'readFileSync(new URL("../mcpb/manifest.json", import.meta.url), "utf8")',
      sourceId: "manifest.mcpb"
    },
    {
      property: "cli",
      expression: 'readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8")',
      sourceId: "source.cli"
    },
    {
      property: "cliHelp",
      expression: 'readFileSync(new URL("../src/cli-help.ts", import.meta.url), "utf8")',
      sourceId: "source.cli-help"
    },
    {
      property: "server",
      expression: 'readFileSync(new URL("../src/server.ts", import.meta.url), "utf8")',
      sourceId: "source.server-ts"
    },
    {
      property: "build",
      expression: 'readFileSync(new URL("../scripts/build-mcpb.mjs", import.meta.url), "utf8")',
      sourceId: "script.mcpb-build"
    },
    {
      property: "consumer",
      expression: 'readFileSync(new URL("../scripts/mcpb-consumer.mjs", import.meta.url), "utf8")',
      sourceId: "script.mcpb-consumer"
    },
    {
      property: "docsApi",
      expression: 'readFileSync(new URL("../docs/api.md", import.meta.url), "utf8")',
      sourceId: "document.api"
    },
    {
      property: "entrypoint",
      expression: 'readFileSync(new URL("../scripts/lib/entrypoint.mjs", import.meta.url), "utf8")',
      sourceId: "script.entrypoint"
    },
    {
      property: "integrity",
      expression: 'readFileSync(new URL("../scripts/check-release-integrity.mjs", import.meta.url), "utf8")',
      sourceId: "script.release-integrity"
    },
    {
      property: "npmArtifact",
      expression: 'readFileSync(new URL("../scripts/npm-package-artifact.mjs", import.meta.url), "utf8")',
      sourceId: "script.npm-artifact"
    },
    {
      property: "packageLock",
      expression: 'readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")',
      sourceId: "manifest.package-lock"
    },
    { property: "packageJson", expression: "packageJson", sourceId: "manifest.package-json" },
    { property: "release", expression: "workflow", sourceId: "fixture.release-workflow" },
    {
      property: "releaseTransaction",
      expression: "releaseTransaction",
      sourceId: "script.release-transaction"
    },
    {
      property: "versionCheck",
      expression: 'readFileSync(new URL("../scripts/check-version-consistency.mjs", import.meta.url), "utf8")',
      sourceId: "script.version-consistency"
    },
    {
      property: "versionSync",
      expression: 'readFileSync(new URL("../scripts/sync-version.mjs", import.meta.url), "utf8")',
      sourceId: "script.version-sync"
    }
  ]);

/** Independent exact current cardinalities for the reviewed transition population. */
export const RELEASE_MUTATION_V3_EXPECTED_DECLARATIVE_COUNT = 0;
export const RELEASE_MUTATION_V3_EXPECTED_LEGACY_COUNT = 330;
export const RELEASE_MUTATION_V3_EXPECTED_IDENTITY_COUNT = 330;
export const RELEASE_MUTATION_V3_EXPECTED_SOURCE_COUNT = 27;

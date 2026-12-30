(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.HFReceivingStores=factory();
})(typeof window==='undefined'?globalThis:window,function(){
const STORES = [
  "Lindenhurst", "Lynbrook", "Island Park", "Bellmore", "Islip",
  "Farmingdale", "Deer Park", "Woodbury", "Huntington", "Ozone Park",
  "Hicksville", "Total Nutrition Syosset", "Selden", "Miller Place", "Lake Grove", "Holbrook", "Ronkonkoma",
];

// Accounts on the Out of State board use the same receiving draft protection.
const OUT_OF_STATE_STORES = [
  "Harrison", "Brookfield", "Fishkill", "Carmel", "Yorktown", "Nourish'd", "Rochelle",
  "PWRBLD Philadelphia", "Ares Philadelphia", "Ares Hamilton",
  "Wyomissing", "Bethlehem", "Meriden", "Orange", "Shelton", "Fairfield",
  "New Castle", "Ares Sewell", "King of Gains", "Ares Mt Laurel",
  "PWRBLD KOP", "Powerhouse East Norriton", "PWRBLD Warrington",
];
const ALL_STORES = STORES.concat(OUT_OF_STATE_STORES);
return {STORES:STORES,OUT_OF_STATE_STORES:OUT_OF_STATE_STORES,ALL_STORES:ALL_STORES};
});

/* DETECTIVES DIGITALES — puente de sincronización Supabase
   Este archivo se carga DESPUÉS del script principal del juego.
   Requiere ejecutar 01_supabase_setup.sql y activar Anonymous Sign-Ins.
*/
(() => {
  "use strict";

  const SUPABASE_URL = "https://asdvlfqkllampyaibnqv.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_ZysvHPL1TYHJxXVuigdvAQ_KVrdEy0h";
  const sb = window.supabase?.createClient
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      })
    : null;

  let activeRole = null;
  let activeUserId = null;
  let cloudInstructorLoaded = false;
  let saveTimer = null;
  let cloudSaveInFlight = false;
  let cloudSaveAgain = false;
  let instructorLoading = false;
  const originalSavePlayers = savePlayers;
  const originalLoadPlayers = loadPlayers;
  const originalRenderStudentMessages = renderStudentMessages;
  const originalSendStudentHelp = sendStudentHelp;
  const originalCheckInstructorAccess = checkInstructorAccess;
  const originalInstructorDashboard = instructorDashboard;
  const originalSaveGrade = saveGrade;
  const originalApproveAutomaticGrades = approveAutomaticGrades;
  const originalRenderTeacherInbox = renderTeacherInbox;
  const originalRenderVideoSettings = renderVideoSettings;

  const normalizeName = value => String(value || "").trim().replace(/\s+/g, " ");
  const playerKeyFor = (name, id) => keyName(name) + "::" + String(id).slice(0, 8);
  const requireClient = () => {
    if (!sb) throw new Error("No se cargó Supabase. Comprueba tu conexión a internet y vuelve a abrir el juego.");
    return sb;
  };
  const throwIfError = result => {
    if (result?.error) throw result.error;
    return result?.data;
  };
  const safeToast = message => {
    if (typeof toast === "function") toast(message);
    else console.info(message);
  };
  const getCurrentUser = async () => {
    const client = requireClient();
    const { data, error } = await client.auth.getUser();
    if (error) throw error;
    if (!data.user) throw new Error("No hay una sesión activa.");
    return data.user;
  };
  const getProfile = async id => {
    const client = requireClient();
    const { data, error } = await client.from("dd_profiles")
      .select("id,display_name,role,created_at").eq("id", id).single();
    if (error) throw error;
    return data;
  };

  async function enterStudentCloud(displayName) {
    const client = requireClient();
    const name = normalizeName(displayName);
    if (name.length < 2 || name.length > 48) throw new Error("Escribe tu nombre completo (2 a 48 caracteres).");

    let { data: sessionData, error: sessionError } = await client.auth.getSession();
    if (sessionError) throw sessionError;
    let user = sessionData.session?.user || null;

    if (user && !user.is_anonymous) {
      await client.auth.signOut();
      user = null;
    }
    if (user) {
      const previousName = normalizeName(user.user_metadata?.display_name || "");
      if (previousName && previousName.toLocaleLowerCase("es") !== name.toLocaleLowerCase("es")) {
        const proceed = confirm(
          `Este navegador ya tiene una sesión de detective para “${previousName}”.\n\n` +
          `Para crear una identidad distinta habrá que cerrar esa sesión. La cuenta anterior y sus datos seguirán en Supabase, ` +
          `pero no se podrá recuperar como usuario anónimo desde otro dispositivo.\n\n¿Crear una nueva identidad para ${name}?`
        );
        if (!proceed) throw new Error(`Continúa con el nombre “${previousName}” en este navegador o inicia la nueva identidad en otro perfil del navegador.`);
        await client.auth.signOut();
        user = null;
      }
    }
    if (!user) {
      const { data, error } = await client.auth.signInAnonymously({ options: { data: { display_name: name } } });
      if (error) throw error;
      user = data.user;
    } else {
      const { data, error } = await client.auth.updateUser({ data: { display_name: name } });
      if (error) throw error;
      user = data.user;
    }

    // El trigger de Auth crea el perfil; el cliente solo puede actualizar su display_name.
    const { error: profileError } = await client.from("dd_profiles")
      .update({ display_name: name }).eq("id", user.id);
    if (profileError) throw profileError;

    const { error: stateError } = await client.from("dd_student_state")
      .upsert({ user_id: user.id, payload: {} }, { onConflict: "user_id", ignoreDuplicates: true });
    if (stateError) throw stateError;

    const profile = await getProfile(user.id);
    if (profile.role !== "student" || !user.is_anonymous) {
      await client.auth.signOut();
      throw new Error("La cuenta no tiene el perfil de estudiante esperado.");
    }
    return { user, profile };
  }

  async function loginInstructor(email, password) {
    const client = requireClient();
    const normalizedEmail = String(email || "").trim();
    if (!normalizedEmail || !password) throw new Error("Escribe el correo y la contraseña del instructor.");
    const { data, error } = await client.auth.signInWithPassword({ email: normalizedEmail, password: String(password) });
    if (error) throw new Error("No se pudo iniciar sesión. Verifica el correo y la contraseña.");
    try {
      const profile = await getProfile(data.user.id);
      if (profile.role !== "instructor" || data.user.is_anonymous) {
        await client.auth.signOut();
        throw new Error("Esta cuenta no tiene permisos de instructor. El administrador debe asignarle el rol instructor en Supabase.");
      }
      return { user: data.user, profile };
    } catch (errorProfile) {
      if (String(errorProfile.message || "").includes("permisos de instructor")) throw errorProfile;
      await client.auth.signOut();
      throw new Error("No se pudo validar el perfil docente. Comprueba que ejecutaste el SQL y asignaste el rol instructor.");
    }
  }

  async function saveStudentCloud() {
    if (activeRole !== "student" || !activeUserId || !players[currentName]) return;
    if (cloudSaveInFlight) { cloudSaveAgain = true; return; }
    cloudSaveInFlight = true;
    try {
      const p = players[currentName];
      const client = requireClient();
      const drafts = p.drafts || {};
      const resume = p.resume || null;
      const payload = { drafts, resume, theme: Number(p.theme ?? themeIndex) || 0 };
      const { error: stateError } = await client.from("dd_student_state").upsert({
        user_id: activeUserId,
        payload,
        current_mission: Math.max(0, Math.min(10, Number(resume?.mission ?? currentIndex) || 0)),
        current_question: Math.max(0, Math.min(9, Number(resume?.question ?? questionIndex) || 0)),
        theme_index: Math.max(0, Math.min(5, Number(p.theme ?? themeIndex) || 0)),
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });
      if (stateError) throw stateError;

      const rows = Object.entries(p.answers || {}).map(([key, answer]) => {
        const [m, q] = key.split("-").map(Number);
        return { student_id: activeUserId, mission_index: m, question_index: q, answer: String(answer || "").trim() };
      }).filter(r => Number.isInteger(r.mission_index) && Number.isInteger(r.question_index) && r.answer.length > 0);
      if (rows.length) {
        const { error } = await client.from("dd_responses").upsert(rows, { onConflict: "student_id,mission_index,question_index" });
        if (error) throw error;
      }

      // La base valida que las 10 respuestas existan antes de registrar la misión como completada.
      for (const missionIndex of [...new Set(p.completed || [])].sort((a,b)=>a-b)) {
        const { error } = await client.rpc("dd_complete_mission", { p_mission_index: missionIndex });
        if (error && !String(error.message || "").includes("Primero completa")) throw error;
      }
      const state = document.getElementById("saveState");
      if (state) state.textContent = "🟢 Progreso sincronizado con la nube.";
    } catch (error) {
      console.error("No se pudo sincronizar el progreso:", error);
      const state = document.getElementById("saveState");
      if (state) state.textContent = "🟠 Guardado local; no se pudo sincronizar. Revisa tu conexión.";
    } finally {
      cloudSaveInFlight = false;
      if (cloudSaveAgain) { cloudSaveAgain = false; scheduleCloudSave(250); }
    }
  }

  function scheduleCloudSave(delay = 850) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveStudentCloud, delay);
  }

  async function loadStudentBundle(userId, displayName, localCandidate = null) {
    const client = requireClient();
    const [profileRes, stateRes, responseRes, completionRes, evaluationRes, messageRes, videoRes] = await Promise.all([
      client.from("dd_profiles").select("id,display_name,role").eq("id", userId).single(),
      client.from("dd_student_state").select("*").eq("user_id", userId).single(),
      client.from("dd_responses").select("id,mission_index,question_index,answer,updated_at").eq("student_id", userId),
      client.from("dd_mission_completions").select("mission_index,completed_at").eq("student_id", userId),
      client.from("dd_evaluations").select("response_id,score,feedback,source,flag,approved,updated_at"),
      client.from("dd_messages").select("*").eq("student_id", userId).order("created_at", { ascending: false }),
      client.from("dd_mission_videos").select("mission_index,video_url,published").eq("published", true)
    ]);
    for (const result of [profileRes,stateRes,responseRes,completionRes,evaluationRes,messageRes,videoRes]) if (result.error) throw result.error;
    const profile = profileRes.data;
    const state = stateRes.data;
    const responseRows = responseRes.data || [];
    const responseIds = {};
    const answers = {};
    responseRows.forEach(r => { const k = r.mission_index + "-" + r.question_index; answers[k] = r.answer; responseIds[k] = r.id; });
    const evalMap = new Map((evaluationRes.data || []).map(e => [e.response_id,e]));
    const grades = {};
    responseRows.forEach(r => {
      const e = evalMap.get(r.id);
      if (e && e.approved) grades[r.mission_index + "-" + r.question_index] = {
        score: Number(e.score), feedback: e.feedback || "", approved: true,
        auto: e.source === "heuristic", flag: Boolean(e.flag), source: e.source
      };
    });
    const messageIds = (messageRes.data || []).map(m => m.id);
    let replies = [];
    if (messageIds.length) {
      const { data, error } = await client.from("dd_message_replies").select("*").in("message_id",messageIds).order("created_at", { ascending: true });
      if (error) throw error;
      replies = data || [];
    }
    const supportMessages = (messageRes.data || []).map(m => {
      const list = replies.filter(r => r.message_id === m.id);
      const last = list[list.length - 1];
      const type = m.category === "hint" ? "Necesito una pista" : m.category === "technical" ? "Problema técnico" : "Tengo una pregunta";
      return { id:m.id, type, category:m.category, text:m.body, mission:m.mission_index, question:m.question_index ?? 0,
        createdAt:m.created_at, status:m.status, reply:last?.body || "", repliedAt:last?.created_at || null, readAt:null };
    });
    const localAnswers = localCandidate?.answers || {};
    const cloudAnswers = { ...localAnswers, ...answers };
    const drafts = { ...(localCandidate?.drafts || {}), ...((state?.payload && state.payload.drafts) || {}) };
    const completed = (completionRes.data || []).map(x => x.mission_index).sort((a,b)=>a-b);
    const p = {
      name: profile.display_name || displayName,
      _playerKey: userId,
      cloudId: userId,
      answers: cloudAnswers,
      drafts,
      completed: [...new Set([...(localCandidate?.completed || []), ...completed])].sort((a,b)=>a-b),
      grades,
      responseIds,
      supportMessages,
      resume: state?.payload?.resume || localCandidate?.resume || null,
      theme: Number(state?.theme_index ?? state?.payload?.theme ?? localCandidate?.theme ?? 0),
      createdAt: localCandidate?.createdAt || profile.created_at || new Date().toISOString(),
      updatedAt: state?.updated_at || new Date().toISOString()
    };
    missionVideos = missionVideos || {};
    (videoRes.data || []).forEach(v => { missionVideos[v.mission_index] = v.video_url; });
    return { profile, player:p };
  }

  async function loadInstructorCloud() {
    const client = requireClient();
    const user = await getCurrentUser();
    const profile = await getProfile(user.id);
    if (profile.role !== "instructor" || user.is_anonymous) throw new Error("Acceso restringido al instructor.");
    const [profiles, states, responses, evaluations, completions, messages, videos] = await Promise.all([
      client.from("dd_profiles").select("id,display_name,created_at").eq("role","student"),
      client.from("dd_student_state").select("user_id,payload,current_mission,current_question,theme_index,updated_at"),
      client.from("dd_responses").select("id,student_id,mission_index,question_index,answer,updated_at"),
      client.from("dd_evaluations").select("response_id,score,feedback,source,flag,approved,evaluator_id,updated_at"),
      client.from("dd_mission_completions").select("student_id,mission_index,completed_at"),
      client.from("dd_messages").select("*"),
      client.from("dd_mission_videos").select("mission_index,video_url,published")
    ]);
    for (const result of [profiles,states,responses,evaluations,completions,messages,videos]) if (result.error) throw result.error;
    const replyRows = (messages.data || []).length
      ? await client.from("dd_message_replies").select("*").order("created_at",{ascending:true})
      : {data:[],error:null};
    if (replyRows.error) throw replyRows.error;

    const nextPlayers = {};
    (profiles.data || []).forEach(profileRow => {
      const k = playerKeyFor(profileRow.display_name, profileRow.id);
      const state = (states.data || []).find(x => x.user_id === profileRow.id);
      nextPlayers[k] = {
        _playerKey:k, cloudId:profileRow.id, name:profileRow.display_name,
        completed:(completions.data || []).filter(x=>x.student_id===profileRow.id).map(x=>x.mission_index).sort((a,b)=>a-b),
        answers:{}, drafts:(state?.payload?.drafts)||{}, grades:{}, responseIds:{}, supportMessages:[],
        resume:state?.payload?.resume||null, theme:Number(state?.theme_index ?? state?.payload?.theme ?? 0),
        createdAt:profileRow.created_at, updatedAt:state?.updated_at||new Date().toISOString()
      };
    });
    const idToKey = new Map(Object.entries(nextPlayers).map(([k,p])=>[p.cloudId,k]));
    const responseToKey = new Map();
    (responses.data || []).forEach(r => {
      const pk = idToKey.get(r.student_id); if(!pk) return;
      const key = r.mission_index + "-" + r.question_index;
      nextPlayers[pk].answers[key] = r.answer;
      nextPlayers[pk].responseIds[key] = r.id;
      responseToKey.set(r.id,{pk,key});
    });
    (evaluations.data || []).forEach(e => {
      const ref = responseToKey.get(e.response_id); if(!ref) return;
      nextPlayers[ref.pk].grades[ref.key] = {
        score:Number(e.score),feedback:e.feedback||"",source:e.source,
        auto:e.source==="heuristic",flag:Boolean(e.flag),approved:Boolean(e.approved),reviewedAt:e.updated_at
      };
    });
    (messages.data || []).forEach(m => {
      const pk = idToKey.get(m.student_id); if(!pk) return;
      const list = (replyRows.data || []).filter(r=>r.message_id===m.id);
      const last = list[list.length-1];
      nextPlayers[pk].supportMessages.push({
        id:m.id,category:m.category,type:m.category==="hint"?"Necesito una pista":m.category==="technical"?"Problema técnico":"Tengo una pregunta",
        text:m.body,mission:m.mission_index,question:m.question_index??0,createdAt:m.created_at,status:m.status,
        reply:last?.body||"",repliedAt:last?.created_at||null,readAt:null
      });
    });
    players = nextPlayers;
    (videos.data || []).forEach(v => { if(v.published) missionVideos[v.mission_index]=v.video_url; });
    cloudInstructorLoaded = true;
    try { localStorage.setItem("sombraPlayersOpenV2", JSON.stringify(players)); } catch(e) {}
    try { localStorage.setItem("sombraMissionVideosV1", JSON.stringify(missionVideos)); } catch(e) {}
    return { profile, players:nextPlayers };
  }

  async function sendMessageCloud({category,mission,question,body}) {
    const user = await getCurrentUser();
    if (!user.is_anonymous) throw new Error("La consulta solo está disponible desde el espacio del estudiante.");
    const { data, error } = await requireClient().from("dd_messages").insert({
      student_id:user.id, category, mission_index:mission, question_index:question, body:String(body||"").trim()
    }).select().single();
    if (error) throw error;
    return data;
  }

  async function getStudentMessagesCloud() {
    const user = await getCurrentUser();
    const client = requireClient();
    const { data: messages, error } = await client.from("dd_messages").select("*")
      .eq("student_id",user.id).order("created_at",{ascending:false});
    if (error) throw error;
    const ids=(messages||[]).map(m=>m.id);
    let replies=[];
    if(ids.length){const result=await client.from("dd_message_replies").select("*").in("message_id",ids).order("created_at",{ascending:true});if(result.error)throw result.error;replies=result.data||[];}
    return (messages||[]).map(m=>{
      const list=replies.filter(r=>r.message_id===m.id),last=list[list.length-1];
      return {id:m.id,category:m.category,type:m.category==="hint"?"Necesito una pista":m.category==="technical"?"Problema técnico":"Tengo una pregunta",text:m.body,
        mission:m.mission_index,question:m.question_index??0,createdAt:m.created_at,status:m.status,reply:last?.body||"",repliedAt:last?.created_at||null,readAt:null};
    });
  }

  async function replyToMessageCloud(messageId, body) {
    const client=requireClient(), user=await getCurrentUser(), profile=await getProfile(user.id);
    if(profile.role!=="instructor"||user.is_anonymous)throw new Error("Solo el instructor puede responder consultas.");
    const text=String(body||"").trim();if(!text)throw new Error("Escribe una respuesta.");
    const {error:insertError}=await client.from("dd_message_replies").insert({message_id:messageId,instructor_id:user.id,body:text});
    if(insertError)throw insertError;
    const {error:updateError}=await client.from("dd_messages").update({status:"answered"}).eq("id",messageId);
    if(updateError)throw updateError;
  }

  async function saveEvaluationCloud(player, key, grade) {
    if(!player?.cloudId||!player.responseIds?.[key]) return;
    const user=await getCurrentUser(),profile=await getProfile(user.id);
    if(profile.role!=="instructor")throw new Error("Solo el instructor puede evaluar.");
    const client=requireClient();
    const source=grade.auto?(grade.teacherAdjusted?"manual":"heuristic"):(grade.source||"manual");
    const {error}=await client.from("dd_evaluations").upsert({
      response_id:player.responseIds[key],score:Number(grade.score),feedback:String(grade.feedback||""),
      source,flag:Boolean(grade.flag),approved:Boolean(grade.approved),evaluator_id:user.id,
      updated_at:new Date().toISOString()
    },{onConflict:"response_id"});
    if(error)throw error;
  }

  async function saveMissionVideoCloud(index, url) {
    const user=await getCurrentUser(),profile=await getProfile(user.id);
    if(profile.role!=="instructor")throw new Error("Solo el instructor puede administrar videos.");
    const {error}=await requireClient().from("dd_mission_videos").upsert({
      mission_index:index,video_url:String(url||""),published:true,updated_by:user.id,updated_at:new Date().toISOString()
    },{onConflict:"mission_index"});
    if(error)throw error;
  }

  async function loadPublishedVideos() {
    const {data,error}=await requireClient().from("dd_mission_videos").select("mission_index,video_url,published").eq("published",true);
    if(error)throw error;
    missionVideos={};(data||[]).forEach(v=>missionVideos[v.mission_index]=v.video_url);
    try{localStorage.setItem("sombraMissionVideosV1",JSON.stringify(missionVideos));}catch(e){}
    return missionVideos;
  }

  // Extiende el guardado local existente: primero conserva copia local y después sincroniza nube.
  savePlayers = function() {
    originalSavePlayers();
    if(activeRole === "student") scheduleCloudSave();
  };
  loadPlayers = function() {
    if(activeRole === "instructor" && cloudInstructorLoaded) return;
    originalLoadPlayers();
  };

  async function handleStudentEntry() {
    const name=normalizeName(document.getElementById("studentName")?.value);
    const errorBox=document.getElementById("studentError");
    if(!name){if(errorBox)errorBox.textContent="Escribe tu nombre para entrar.";return;}
    const button=document.getElementById("enterStudent");if(button)button.disabled=true;
    try {
      const oldLocal = players[keyName(name)] || null;
      const {user,profile}=await enterStudentCloud(name);
      activeRole="student";activeUserId=user.id;cloudInstructorLoaded=false;localInstructorAuthenticated=false;
      const bundle=await loadStudentBundle(user.id,profile.display_name,oldLocal);
      players={};players[user.id]=bundle.player;bundle.player._playerKey=user.id;currentName=user.id;
      themeIndex=bundle.player.theme||0;applyTheme();
      await loadPublishedVideos();
      // Migra al servidor cualquier avance local previo que aún no estuviera sincronizado.
      if(oldLocal && Object.keys(oldLocal.answers||{}).length) scheduleCloudSave(100);
      document.getElementById("topStatus").textContent="EN LÍNEA · DETECTIVE";
      if(errorBox)errorBox.textContent="";
      renderMap();
      const p=me();
      if(p.resume&&Number.isInteger(p.resume.mission)&&p.resume.mission<11&&!p.completed.includes(p.resume.mission)){
        const resume=confirm(`Encontré tu investigación guardada en «${missions[p.resume.mission].title}», pregunta ${(p.resume.question||0)+1}. ¿Quieres continuar donde quedaste?`);
        if(resume){currentIndex=p.resume.mission;questionIndex=Math.max(0,Math.min(9,p.resume.question||0));show("missionScreen");renderQuestion();}
      }
    } catch(error) {
      console.error(error);
      if(errorBox)errorBox.textContent=error.message||"No se pudo conectar. Revisa Supabase y vuelve a intentarlo.";
    } finally {if(button)button.disabled=false;}
  }

  async function handleInstructorLogin() {
    const email=document.getElementById("instructorEmail")?.value.trim();
    const password=document.getElementById("instructorPassword")?.value||"";
    const errorBox=document.getElementById("instructorError"),button=document.getElementById("enterInstructor");
    if(button)button.disabled=true;
    try {
      const result=await loginInstructor(email,password);
      activeRole="instructor";activeUserId=result.user.id;localInstructorAuthenticated=true;cloudInstructorLoaded=false;
      await loadInstructorCloud();
      if(errorBox)errorBox.textContent="";
      document.getElementById("instructorPassword").value="";
      document.getElementById("topStatus").textContent="INSTRUCTOR · SESIÓN SEGURA";
      // La consola existente conserva su interfaz, pero carga participantes desde Supabase.
      originalInstructorDashboard();
    } catch(error) {
      console.error(error);
      localInstructorAuthenticated=false;
      if(errorBox)errorBox.textContent=error.message||"No se pudo validar el acceso docente.";
    } finally {if(button)button.disabled=false;}
  }

  async function renderTeacherInboxCloud() {
    const host=document.getElementById("teacherMessageList");
    if(!host)return;
    const rows=[];
    Object.entries(players).forEach(([pk,p])=>(p.supportMessages||[]).forEach(m=>rows.push({pk,p,m})));
    rows.sort((a,b)=>new Date(b.m.createdAt)-new Date(a.m.createdAt));
    host.innerHTML=rows.length?rows.map(({pk,p,m})=>`<article class="message-card"><div class="message-meta"><b>${safe(p.name)}</b> · ${safe(m.type)} · Misión ${m.mission+1}, pregunta ${m.question+1} · ${new Date(m.createdAt).toLocaleString("es-CO")}</div><p>${safe(m.text)}</p>${m.reply?`<div class="message-reply"><b>Respuesta enviada</b><br>${safe(m.reply)}</div>`:`<span class="message-state">Pendiente</span>`}<div class="message-compose"><label for="cloud-reply-${safe(m.id)}">Responder a ${safe(p.name)}</label><textarea class="field" id="cloud-reply-${safe(m.id)}" maxlength="1200" placeholder="Escribe una orientación o una pista...">${safe(m.reply||"")}</textarea><button class="btn-primary" type="button" data-cloud-reply="${safe(pk)}|${safe(m.id)}">${m.reply?"Actualizar respuesta":"Enviar respuesta"}</button></div></article>`).join(""):'<div class="empty-state">Todavía no hay consultas en la base de datos.</div>';
    host.querySelectorAll("[data-cloud-reply]").forEach(button=>button.addEventListener("click",async()=>{
      const [pk,id]=button.dataset.cloudReply.split("|");const player=players[pk];const message=player?.supportMessages?.find(x=>x.id===id);
      const field=host.querySelector(`#cloud-reply-${CSS.escape(id)}`);const text=field?.value.trim();
      if(!text)return safeToast("Escribe una respuesta antes de enviarla.");
      button.disabled=true;
      try{await replyToMessageCloud(id,text);message.reply=text;message.status="answered";message.repliedAt=new Date().toISOString();renderTeacherInboxCloud();safeToast("Respuesta enviada al detective.");}
      catch(error){console.error(error);safeToast(error.message||"No se pudo enviar la respuesta.");button.disabled=false;}
    }));
  }

  renderStudentMessages = async function() {
    const p=me();if(!p||activeRole!=="student")return originalRenderStudentMessages();
    try{p.supportMessages=await getStudentMessagesCloud();originalRenderStudentMessages();}
    catch(error){console.error(error);originalRenderStudentMessages();safeToast("No se pudieron actualizar tus mensajes. Revisa tu conexión.");}
  };

  sendStudentHelp = async function() {
    const p=me();if(!p)return;
    const text=document.getElementById("helpMessage").value.trim();if(!text)return safeToast("Escribe tu pregunta antes de enviarla.");
    const type=document.getElementById("helpType").value;
    const category=type.includes("pista")?"hint":type.includes("técnico")?"technical":"question";
    const button=document.getElementById("sendHelpMessage");button.disabled=true;
    try{
      const row=await sendMessageCloud({category,mission:currentIndex,question:questionIndex,body:text});
      p.supportMessages=p.supportMessages||[];p.supportMessages.unshift({id:row.id,category,type,text,mission:currentIndex,question:questionIndex,createdAt:row.created_at,status:"pending",reply:"",repliedAt:null,readAt:null});
      document.getElementById("helpMessage").value="";originalSavePlayers();
      await renderStudentMessages();safeToast("Consulta enviada al instructor.");
    }catch(error){console.error(error);safeToast(error.message||"No se pudo enviar la consulta.");}
    finally{button.disabled=false;}
  };

  // La consola docente recibe mensajes ya sincronizados desde Supabase.
  renderTeacherInbox = function() { return renderTeacherInboxCloud(); };

  // Los videos guardados por el instructor se publican para todos los detectives.
  renderVideoSettings = function() {
    originalRenderVideoSettings();
    const host=document.getElementById("videoSettingsGrid");if(!host)return;
    host.querySelectorAll("[data-save-video]").forEach(button=>button.addEventListener("click",async()=>{
      const index=Number(button.dataset.saveVideo),url=missionVideos[index]||"";
      try{await saveMissionVideoCloud(index,url);safeToast("Video publicado en Supabase para la misión "+(index+1)+".");}
      catch(error){console.error(error);safeToast(error.message||"No se pudo publicar el video.");}
    }));
  };

  // Evaluación preliminar local: no inventa IA; genera sugerencias con la rúbrica actual.
  function runAutoAssessCloud() {
    if(activeRole!=="instructor")return safeToast("Inicia sesión como instructor.");
    let newGrades=0,total=0,flagged=0;
    Object.values(players).forEach(p=>{
      newGrades+=ensureAutoGradesForPlayer(p);
      total+=Object.keys(p.answers||{}).length;
      Object.values(p.grades||{}).forEach(g=>{if(g&&g.auto&&g.flag&&!g.approved)flagged++;});
    });
    originalSavePlayers();
    renderTeacherReview();
    refreshTeacherStats();
    const status=document.getElementById("autoEvalStatus");
    const message=`Valoración preliminar aplicada a ${newGrades} respuestas nuevas. ${total} respuestas registradas; ${flagged} requieren revisión prioritaria.`;
    if(status)status.textContent=message;
    if(typeof setTeacherTab==="function")setTeacherTab("evaluation");
    safeToast(message);
  }

  // Persistir cada evaluación confirmada en la base de datos.
  saveGrade = function(key) {
    originalSaveGrade(key);
    if(activeRole!=="instructor")return;
    const p=players[reviewStudentKey],grade=p?.grades?.[key];
    if(p&&grade)saveEvaluationCloud(p,key,grade).then(()=>safeToast("Valoración sincronizada.")).catch(error=>{console.error(error);safeToast(error.message||"No se pudo sincronizar la valoración.");});
  };
  approveAutomaticGrades = function() {
    if(activeRole!=="instructor")return safeToast("Inicia sesión como instructor.");
    let count=0;const jobs=[];
    Object.values(players).forEach(p=>Object.entries(p.grades||{}).forEach(([key,grade])=>{
      if(grade&&grade.auto&&!grade.approved){grade.approved=true;grade.approvedAt=new Date().toISOString();count++;}
      if(grade&&grade.auto&&grade.approved)jobs.push(saveEvaluationCloud(p,key,grade));
    }));
    originalSavePlayers();
    Promise.all(jobs).then(()=>{renderTeacherReview();refreshTeacherStats();safeToast(`${count} valoraciones automáticas confirmadas y sincronizadas.`);})
      .catch(error=>{console.error(error);safeToast(error.message||"Algunas valoraciones no se pudieron sincronizar.");});
  };

  // Cargar de forma asíncrona los datos remotos antes de mostrar la consola.
  instructorDashboard = async function() {
    if(activeRole!=="instructor")return safeToast("Inicia sesión como instructor para abrir esta consola.");
    try{
      await loadInstructorCloud();
      // El dashboard original conserva el diseño. Evitamos que reemplace los datos cloud con localStorage.
      const loader=loadPlayers;
      loadPlayers=function(){};
      try{originalInstructorDashboard();}finally{loadPlayers=loader;}
      await renderTeacherInboxCloud();
      renderVideoSettings();
    }catch(error){console.error(error);safeToast(error.message||"No se pudieron cargar los datos del instructor.");}
  };

  // El login del instructor usa correo y contraseña de Supabase, nunca un PIN en el HTML.
  checkInstructorAccess = handleInstructorLogin;
  const enterInstructorButton=document.getElementById("enterInstructor");
  if(enterInstructorButton)enterInstructorButton.onclick=handleInstructorLogin;
  const emailInput=document.getElementById("instructorEmail");
  if(emailInput)emailInput.addEventListener("keydown",event=>{if(event.key==="Enter")document.getElementById("instructorPassword")?.focus();});
  const studentButton=document.getElementById("enterStudent");
  if(studentButton)studentButton.onclick=handleStudentEntry;
  const logoutButton=document.getElementById("instructorLogout");
  if(logoutButton)logoutButton.onclick=async()=>{
    try{await requireClient().auth.signOut();}catch(error){console.error(error);}
    activeRole=null;activeUserId=null;cloudInstructorLoaded=false;localInstructorAuthenticated=false;
    document.getElementById("topStatus").textContent="ARCHIVO ABIERTO";
    show("homeScreen");
  };
  const finalChangeButton=document.getElementById("finalChange");
  if(finalChangeButton)finalChangeButton.onclick=()=>{currentName="";show("homeScreen");safeToast("Para continuar con otro detective en este navegador, inicia una nueva identidad. La sesión anónima anterior se cerrará al confirmarlo.");};

  document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="hidden"&&activeRole==="student")saveStudentCloud();});
  window.addEventListener("pagehide",()=>{if(activeRole==="student")saveStudentCloud();});

  window.DDCloud = {
    client:sb,
    enterStudent:enterStudentCloud,
    loginInstructor,
    loadStudentBundle,
    saveStudentCloud,
    loadInstructorCloud,
    sendMessage:sendMessageCloud,
    getStudentMessages:getStudentMessagesCloud,
    replyToMessage:replyToMessageCloud,
    saveEvaluation:saveEvaluationCloud,
    saveMissionVideo:saveMissionVideoCloud,
    runAutoAssess:runAutoAssessCloud,
    loadPublishedVideos,
    signOut:async()=>{const client=requireClient();const {error}=await client.auth.signOut();if(error)throw error;activeRole=null;activeUserId=null;localInstructorAuthenticated=false;},
    get status(){return {role:activeRole,userId:activeUserId,ready:!!sb};}
  };

  if(!sb) {
    const msg="No se pudo cargar Supabase JS. Necesitas conexión a internet para acceder con cuentas y sincronizar el juego.";
    console.error(msg);
    const status=document.getElementById("topStatus");if(status)status.textContent="SIN CONEXIÓN";
  } else {
    sb.auth.getSession().then(({data})=>{
      if(data.session?.user?.is_anonymous){activeRole="student";activeUserId=data.session.user.id;}
    }).catch(console.error);
    console.info("Detectives Digitales: puente Supabase cargado. Ejecuta 01_supabase_setup.sql y habilita Anonymous Sign-Ins.");
  }
})();

ALTER TABLE "app"."work_prompts" ADD COLUMN "host_file_refs" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_host_file_refs_ck" CHECK (("host_file_refs" is null or
    case when jsonb_typeof("host_file_refs"->'files')='array' then
      "host_file_refs"=jsonb_build_object('checkoutGeneration',"host_file_refs"->>'checkoutGeneration','files',"host_file_refs"->'files')
      and "host_file_refs"->>'checkoutGeneration' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      and jsonb_array_length("host_file_refs"->'files') between 1 and 10
      and octet_length("host_file_refs"::text)<=65536
      and (("host_file_refs"->'files'->0) is null or (
      ("host_file_refs"->'files'->0)=jsonb_build_object('path',(("host_file_refs"->'files'->0)->>'path'),'identity',("host_file_refs"->'files'->0)->>'identity','expiresAt',(("host_file_refs"->'files'->0)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->0)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->0)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->0)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->0)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->0)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->0)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-0) ? (("host_file_refs"->'files'->0)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-0) ? (("host_file_refs"->'files'->0)->>'identity'))
    )) and (("host_file_refs"->'files'->1) is null or (
      ("host_file_refs"->'files'->1)=jsonb_build_object('path',(("host_file_refs"->'files'->1)->>'path'),'identity',("host_file_refs"->'files'->1)->>'identity','expiresAt',(("host_file_refs"->'files'->1)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->1)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->1)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->1)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->1)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->1)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->1)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-1) ? (("host_file_refs"->'files'->1)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-1) ? (("host_file_refs"->'files'->1)->>'identity'))
    )) and (("host_file_refs"->'files'->2) is null or (
      ("host_file_refs"->'files'->2)=jsonb_build_object('path',(("host_file_refs"->'files'->2)->>'path'),'identity',("host_file_refs"->'files'->2)->>'identity','expiresAt',(("host_file_refs"->'files'->2)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->2)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->2)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->2)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->2)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->2)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->2)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-2) ? (("host_file_refs"->'files'->2)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-2) ? (("host_file_refs"->'files'->2)->>'identity'))
    )) and (("host_file_refs"->'files'->3) is null or (
      ("host_file_refs"->'files'->3)=jsonb_build_object('path',(("host_file_refs"->'files'->3)->>'path'),'identity',("host_file_refs"->'files'->3)->>'identity','expiresAt',(("host_file_refs"->'files'->3)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->3)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->3)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->3)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->3)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->3)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->3)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-3) ? (("host_file_refs"->'files'->3)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-3) ? (("host_file_refs"->'files'->3)->>'identity'))
    )) and (("host_file_refs"->'files'->4) is null or (
      ("host_file_refs"->'files'->4)=jsonb_build_object('path',(("host_file_refs"->'files'->4)->>'path'),'identity',("host_file_refs"->'files'->4)->>'identity','expiresAt',(("host_file_refs"->'files'->4)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->4)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->4)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->4)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->4)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->4)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->4)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-4) ? (("host_file_refs"->'files'->4)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-4) ? (("host_file_refs"->'files'->4)->>'identity'))
    )) and (("host_file_refs"->'files'->5) is null or (
      ("host_file_refs"->'files'->5)=jsonb_build_object('path',(("host_file_refs"->'files'->5)->>'path'),'identity',("host_file_refs"->'files'->5)->>'identity','expiresAt',(("host_file_refs"->'files'->5)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->5)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->5)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->5)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->5)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->5)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->5)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-5) ? (("host_file_refs"->'files'->5)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-5) ? (("host_file_refs"->'files'->5)->>'identity'))
    )) and (("host_file_refs"->'files'->6) is null or (
      ("host_file_refs"->'files'->6)=jsonb_build_object('path',(("host_file_refs"->'files'->6)->>'path'),'identity',("host_file_refs"->'files'->6)->>'identity','expiresAt',(("host_file_refs"->'files'->6)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->6)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->6)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->6)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->6)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->6)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->6)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-6) ? (("host_file_refs"->'files'->6)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-6) ? (("host_file_refs"->'files'->6)->>'identity'))
    )) and (("host_file_refs"->'files'->7) is null or (
      ("host_file_refs"->'files'->7)=jsonb_build_object('path',(("host_file_refs"->'files'->7)->>'path'),'identity',("host_file_refs"->'files'->7)->>'identity','expiresAt',(("host_file_refs"->'files'->7)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->7)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->7)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->7)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->7)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->7)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->7)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-7) ? (("host_file_refs"->'files'->7)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-7) ? (("host_file_refs"->'files'->7)->>'identity'))
    )) and (("host_file_refs"->'files'->8) is null or (
      ("host_file_refs"->'files'->8)=jsonb_build_object('path',(("host_file_refs"->'files'->8)->>'path'),'identity',("host_file_refs"->'files'->8)->>'identity','expiresAt',(("host_file_refs"->'files'->8)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->8)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->8)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->8)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->8)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->8)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->8)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-8) ? (("host_file_refs"->'files'->8)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-8) ? (("host_file_refs"->'files'->8)->>'identity'))
    )) and (("host_file_refs"->'files'->9) is null or (
      ("host_file_refs"->'files'->9)=jsonb_build_object('path',(("host_file_refs"->'files'->9)->>'path'),'identity',("host_file_refs"->'files'->9)->>'identity','expiresAt',(("host_file_refs"->'files'->9)->>'expiresAt'))
      and char_length((("host_file_refs"->'files'->9)->>'path')) between 1 and 1024
      and (("host_file_refs"->'files'->9)->>'path') !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos((("host_file_refs"->'files'->9)->>'path'),chr(92))=0
      and ("host_file_refs"->'files'->9)->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and (("host_file_refs"->'files'->9)->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid((("host_file_refs"->'files'->9)->>'expiresAt'),'timestamp with time zone')
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].path')-9) ? (("host_file_refs"->'files'->9)->>'path'))
      and not ((jsonb_path_query_array("host_file_refs",'$.files[*].identity')-9) ? (("host_file_refs"->'files'->9)->>'identity'))
    ))
    else false end) is true);
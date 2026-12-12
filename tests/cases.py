import json, sys
sys.path.insert(0, '/tmp/ja')
import core
cases_work = [
 ({"id":"hw-1","subjectName":"  Операционные   системы ","title":"Лаба  1","deadlineAt":"2026-12-20T10:00:00",
   "studentSubmission":{"answerText":" ok ","filePath":"a/b.pdf","createdAt":"2026-12-10T12:30:45","mark":5,"autoMark":False},
   "teacherFeedback":{"text":" молодец ","attachmentName":"r.docx","attachmentPath":"x/r.docx"},"teacherName":"Иванов И.И.","filePath":"t/1.pdf"},1),
 ({"id":2,"subjectName":"Сети","title":"T","deadlineAt":None,"studentSubmission":{"mark":0,"createdAt":None},"grade":{"value":3},"comment":"текст задания",
   "feedback":"хорошо","checkedAt":"2026-12-11T09:00:00","teacher":{"fullName":"Петров П."}},2),
 ({"id":3,"subjectName":"X","title":"Y","studentSubmission":{"mark":"0","autoMark":1},"nested":{"deep":{"mark":"4.5"}},"teacherFeedback":{}},5),
 ({"id":4,"subjectName":None,"title":None},1),
 ({"id":5,"subjectName":"A","title":"B","studentSubmission":"oops","teacherFeedback":["x"],"score":True,"rating":" 0.0 ","points":7.5},0),
]
tags = ["Операционные системы","Сети","Математика","Основы права","Литература","","  ","a b","Программирование на C++","Иностранный язык (английский) продвинутый","ИТ","x"]
links = [{"id":"hw-14771","filePath":"a b/ф(1)!.pdf"},{"id":99,"filePath":"x*y'z/~.docx"},{"id":"q","filePath":""}]
out = {
 "work":[core.norm_work(i,s) for i,s in cases_work],
 "tags":[core.auto_tag(t) for t in tags],
 "links":[core.task_link(t) for t in links],
 "urls":[core.clean_url(u) for u in ["example.com","http://a b","ftp://x.y","https://ok.ru/p?q=1","",None,"localhost:99999"]],
}
json.dump({"in":{"work":cases_work,"tags":tags,"links":links,"urls":["example.com","http://a b","ftp://x.y","https://ok.ru/p?q=1","",None,"localhost:99999"]},"py":out}, open('cases.json','w'), ensure_ascii=False)
print('ok')

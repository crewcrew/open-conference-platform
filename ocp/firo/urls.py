from django.urls import path

from . import views

app_name = "firo"
urlpatterns = [
    path("", views.front_door, name="home"),
    path("<slug:slug>/", views.app, name="app"),
    path("<slug:slug>/api/state", views.state, name="state"),
    path("<slug:slug>/api/run", views.run, name="run"),
    path("<slug:slug>/api/code", views.discount, name="discount"),
    path("<slug:slug>/api/signin", views.ask_to_sign_in, name="ask"),
    path("<slug:slug>/api/signin/code", views.enter_code, name="enter"),
    path("<slug:slug>/api/signin/name", views.give_name, name="name"),
    path("<slug:slug>/api/signout", views.leave, name="leave"),
    path("<slug:slug>/api/as", views.act_as, name="as"),
    path("<slug:slug>/api/card/<str:token>", views.card, name="card"),
    path("<slug:slug>/signin/<str:token>/", views.signin_link, name="signin"),
    path("<slug:slug>/open/<str:token>/", views.open_link, name="open"),
    path("<slug:slug>/stop/<str:token>/", views.stop, name="stop"),
    path("<slug:slug>/paid/<str:token>/", views.after_card, name="paid"),
    path("<slug:slug>/unpaid/<str:token>/", views.after_card, name="unpaid"),
    path("<slug:slug>/pay/test/<str:ref>/", views.test_pay, name="test_pay"),
]
